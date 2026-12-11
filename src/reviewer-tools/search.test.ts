import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";
import { perFile, search } from "./search.js";
import type { Workspace } from "./types.js";

const dirs: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

async function setup(
	files: Record<string, string>,
	over: Partial<Workspace> = {},
	second?: Record<string, string | null>,
) {
	const repo = await makeFixtureRepo(files, {
		...(second === undefined ? {} : { second }),
	});
	dirs.push(repo.dir);
	const ws: Workspace = {
		headRoot: repo.dir,
		baseRoot: async () => repo.dir,
		renamedFrom: () => undefined,
		excluded: () => false,
		skippedPaths: [],
		trusted: true,
		...over,
	};
	return { env: { ws }, repo };
}

async function stubRg(script: string): Promise<string> {
	const stubDir = await mkdtemp(join(tmpdir(), "rg-stub-"));
	dirs.push(stubDir);
	const stub = join(stubDir, "rg");
	await writeFile(stub, `#!/bin/sh\n${script}\n`);
	await chmod(stub, 0o755);
	vi.stubEnv("PATH", `${stubDir}:${process.env.PATH}`);
	return stubDir;
}

async function ok(
	p: ReturnType<typeof search>,
): Promise<Exclude<Awaited<ReturnType<typeof search>>, { error: string }>> {
	const r = await p;
	if ("error" in r) throw new Error(`${r.error}: ${r.message}`);
	return r;
}

describe("search", () => {
	it("returns path, line and the matching line as context", async () => {
		const { env } = await setup({
			"src/a.ts": "one\nconst needle = 1;\nthree\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items).toEqual([
			{ path: "src/a.ts", line: 2, context: "const needle = 1;" },
		]);
		expect(page.total).toBe(1);
		expect(page.total_exact).toBe(true);
		expect(page.per_file).toEqual({ "src/a.ts": 1 });
	});

	it("keeps only the 20 files with the most matches in per_file", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 25; i++) {
			files[`f${String(i).padStart(2, "0")}.txt`] = "needle\n".repeat(i + 1);
		}
		const { env } = await setup(files);
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		const counts = Object.values(page.per_file);
		expect(counts).toHaveLength(20);
		expect(Object.keys(page.per_file)[0]).toBe("f24.txt");
		expect(Math.min(...counts)).toBe(6);
	});

	it("omits sensitive files from results", async () => {
		const { env } = await setup({
			".env": "needle=secret\n",
			"deploy/id_rsa": "needle\n",
			"src/env.ts": "const needle = 1;\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["src/env.ts"]);
		expect(page.per_file).toEqual({ "src/env.ts": 1 });
	});

	it("omits a sensitive file even when the glob targets it", async () => {
		const { env } = await setup({
			".env": "needle=secret\n",
			"src/env.ts": "const needle = 1;\n",
		});
		const page = await ok(
			search(env, { pattern: "needle", ref: "head", glob: ".env" }),
		);
		expect(page.items).toEqual([]);
		const all = await ok(
			search(env, { pattern: "needle", ref: "head", glob: "**/.env*" }),
		);
		expect(all.items).toEqual([]);
	});

	it("pins --no-follow: a symlink to a sensitive file is not searched through", async () => {
		const linked = await makeFixtureRepo(
			{ ".env": "needle=secret\n", "keep.txt": "needle\n" },
			{ symlinks: { "alias.txt": ".env" } },
		);
		dirs.push(linked.dir);
		const ws: Workspace = {
			headRoot: linked.dir,
			baseRoot: async () => linked.dir,
			renamedFrom: () => undefined,
			excluded: () => false,
			skippedPaths: [],
			trusted: true,
		};
		const page = await ok(search({ ws }, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["keep.txt"]);
	});

	it("drops a file that holds a credential before counting its matches", async () => {
		const { env } = await setup({
			"notes.txt": `needle -----BEGIN RSA PRIVATE KEY-----\nneedle ghp_${"a".repeat(30)}\nneedle fine\n`,
			"ok.txt": "needle fine\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["ok.txt"]);
		expect(page.total).toBe(1);
	});

	it("drops every match from a file that holds a private key block", async () => {
		const body = "A".repeat(64);
		const { env } = await setup({
			"config.txt": `-----BEGIN RSA PRIVATE KEY-----\n${body}\n${body}\n-----END RSA PRIVATE KEY-----\n`,
			"ok.txt": `${"B".repeat(64)}\nplain\n`,
		});
		const any = await ok(search(env, { pattern: ".", ref: "head" }));
		expect(any.items.map((i) => i.path)).toEqual(["ok.txt", "ok.txt"]);
		expect(any.total).toBe(2);
		const b64 = await ok(
			search(env, { pattern: "^[A-Za-z0-9+/=]{64}$", ref: "head" }),
		);
		expect(b64.items.map((i) => i.path)).toEqual(["ok.txt"]);
		expect(b64.per_file).toEqual({ "ok.txt": 1 });
	});

	it("drops every match from a file over 1 MiB without reading it", async () => {
		const { env } = await setup({
			"big.txt": `needle\n${"x".repeat(1024 * 1024)}\n`,
			"ok.txt": "needle\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["ok.txt"]);
		expect(page.total).toBe(1);
	});

	it("reports an over-1-MiB file separately from a failed scan", async () => {
		const { env } = await setup({
			"big.txt": `needle\n${"x".repeat(1024 * 1024)}\n`,
			"ok.txt": "needle\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.notes).toContain("1 files skipped: over 1 MiB, not scanned");
		expect(page.notes.some((n) => n.includes("could not be scanned"))).toBe(
			false,
		);
	});

	it("stays silent about a file dropped for holding a secret", async () => {
		const { env } = await setup({
			"k.txt": `needle -----BEGIN RSA PRIVATE KEY-----\n`,
			"ok.txt": "needle\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.notes.some((n) => n.includes("skipped"))).toBe(false);
	});

	describe("UTF-16 files", () => {
		const body = "A".repeat(64);
		const pem = `-----BEGIN RSA PRIVATE KEY-----\n${body}\n-----END RSA PRIVATE KEY-----\n`;
		const le = (text: string) =>
			Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(text, "utf16le")]);
		const be = (text: string) => {
			const swapped = Buffer.from(text, "utf16le").swap16();
			return Buffer.concat([Buffer.from([0xfe, 0xff]), swapped]);
		};

		for (const [label, encode] of [
			["LE", le],
			["BE", be],
		] as const) {
			it(`drops matches from a BOM-marked UTF-16${label} file holding a private key`, async () => {
				const repo = await makeFixtureRepo({
					"config.txt": encode(pem),
					"ok.txt": `${"B".repeat(64)}\n`,
				});
				dirs.push(repo.dir);
				const { env } = await setup({}, { headRoot: repo.dir });
				for (const pattern of ["^[A-Za-z0-9+/=]{64}$", "."]) {
					const page = await ok(search(env, { pattern, ref: "head" }));
					expect(page.items.map((i) => i.path)).toEqual(["ok.txt"]);
				}
			});

			it(`still returns matches from a UTF-16${label} file with no secret`, async () => {
				const repo = await makeFixtureRepo({
					"plain.txt": encode("needle in utf16\n"),
				});
				dirs.push(repo.dir);
				const { env } = await setup({}, { headRoot: repo.dir });
				const page = await ok(search(env, { pattern: "needle", ref: "head" }));
				expect(page.items.map((i) => i.path)).toEqual(["plain.txt"]);
			});
		}
	});

	it("finds a tracked file that a .gitignore lists", async () => {
		const { env } = await setup({
			".gitignore": "hidden.txt\n",
			"hidden.txt": "needle\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["hidden.txt"]);
	});

	it("skips .git, node_modules and .serena", async () => {
		const { env } = await setup({
			"node_modules/x/i.js": "needle\n",
			"pkg/node_modules/y.js": "needle\n",
			".serena/m.md": "needle\n",
			"keep.txt": "needle\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["keep.txt"]);
	});

	it("pages stably across two runs and joined pages equal the full list", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 12; i++) files[`d/f${i}.txt`] = "needle\nneedle\n";
		const { env } = await setup(files);
		const run = async () => {
			const out: unknown[] = [];
			let offset: number | null = 0;
			while (offset !== null) {
				const page = await ok(
					search(env, { pattern: "needle", ref: "head", offset, limit: 10 }),
				);
				out.push(...page.items);
				offset = page.next_offset;
			}
			return out;
		};
		const first = await run();
		expect(first).toHaveLength(24);
		expect(await run()).toEqual(first);
	});

	it("narrows with a glob", async () => {
		const { env } = await setup({ "a.ts": "needle\n", "b.md": "needle\n" });
		const page = await ok(
			search(env, { pattern: "needle", ref: "head", glob: "*.md" }),
		);
		expect(page.items.map((i) => i.path)).toEqual(["b.md"]);
	});

	it("treats a pattern starting with a dash as a pattern", async () => {
		const { env } = await setup({ "a.txt": "x --foo y\n" });
		const page = await ok(search(env, { pattern: "--foo", ref: "head" }));
		expect(page.total).toBe(1);
	});

	it("stops counting at 5000 matches and marks the total inexact", async () => {
		const { env } = await setup({ "big.txt": "needle\n".repeat(5200) });
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.total).toBe(5000);
		expect(page.total_exact).toBe(false);
		expect(page.notes.join(" ")).toContain("5000");
	});

	it("returns bad_args for an invalid regex", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const r = await search(env, { pattern: "(", ref: "head" });
		expect(r).toMatchObject({ error: "bad_args" });
	});

	it("returns bad_args for a negated glob", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const r = await search(env, { pattern: "x", ref: "head", glob: "!a.txt" });
		expect(r).toMatchObject({ error: "bad_args" });
	});

	it("cuts a line over 500 characters", async () => {
		const { env } = await setup({ "a.txt": `needle${"x".repeat(900)}\n` });
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items[0]?.context).toHaveLength(500);
	});

	it("skips pyproject.toml and pyrightconfig.json at any depth on an untrusted workspace", async () => {
		const { env } = await setup(
			{
				"pyproject.toml": "needle\n",
				"sub/pyrightconfig.json": "needle\n",
				"sub/pyproject.toml": "needle\n",
				"keep.txt": "needle\n",
			},
			{ trusted: false },
		);
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["keep.txt"]);
		expect(page.notes.join(" ")).toContain("pyproject.toml");
		expect(page.notes.join(" ")).toContain("pyrightconfig.json");
	});

	it("searches pyproject.toml on a trusted workspace", async () => {
		const { env } = await setup({ "pyproject.toml": "needle\n" });
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["pyproject.toml"]);
		expect(page.notes).toEqual([]);
	});

	it("returns warming_up for base when the base checkout is not ready", async () => {
		const { env } = await setup(
			{ "a.txt": "needle\n" },
			{ baseRoot: async () => "warming_up" },
		);
		const r = await search(env, { pattern: "needle", ref: "base" });
		expect(r).toMatchObject({ error: "warming_up" });
	});

	it("searches the base checkout for ref base and the head checkout for ref head", async () => {
		const { repo } = await setup(
			{ "a.txt": "base-needle\n" },
			{},
			{ "a.txt": "head-needle\n" },
		);
		const baseParent = await mkdtemp(join(tmpdir(), "base-"));
		dirs.push(baseParent);
		const baseDir = join(baseParent, "wt");
		await promisify(execFile)(
			"git",
			["worktree", "add", "--detach", baseDir, repo.baseSha],
			{ cwd: repo.dir, env: isolatedEnv() },
		);
		const ws: Workspace = {
			headRoot: repo.dir,
			baseRoot: async () => baseDir,
			renamedFrom: () => undefined,
			excluded: () => false,
			skippedPaths: [],
			trusted: true,
		};
		const base = await ok(search({ ws }, { pattern: "needle", ref: "base" }));
		const head = await ok(search({ ws }, { pattern: "needle", ref: "head" }));
		expect(base.items.map((i) => i.context)).toEqual(["base-needle"]);
		expect(head.items.map((i) => i.context)).toEqual(["head-needle"]);
	});

	it("returns tool_failed with a fixed message when the base checkout cannot be prepared", async () => {
		const { env } = await setup(
			{ "a.txt": "needle\n" },
			{
				baseRoot: async () => {
					throw new Error("git worktree add failed");
				},
			},
		);
		const r = await search(env, { pattern: "needle", ref: "base" });
		expect(r).toEqual({
			error: "tool_failed",
			message: "could not prepare the base checkout",
			detail: "git worktree add failed",
		});
	});

	it("rethrows when the caller aborts while the base checkout is being prepared", async () => {
		const controller = new AbortController();
		const { env } = await setup(
			{ "a.txt": "needle\n" },
			{
				baseRoot: async () => {
					controller.abort();
					throw new Error("aborted build");
				},
			},
		);
		await expect(
			search(
				{ ...env, signal: controller.signal },
				{ pattern: "needle", ref: "base" },
			),
		).rejects.toThrow("aborted build");
	});

	it("rethrows an AbortError when the signal is already aborted", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const controller = new AbortController();
		controller.abort();
		await expect(
			search(
				{ ...env, signal: controller.signal },
				{ pattern: "needle", ref: "head" },
			),
		).rejects.toMatchObject({ name: "AbortError" });
	});

	it("returns a timeout error and kills ripgrep when the search runs too long", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const stubDir = await stubRg(
			'echo $$ > "$(dirname "$0")/pid"\nexec sleep 30',
		);
		const r = await search(
			{ ...env, timeoutMs: 1000 },
			{ pattern: "needle", ref: "head" },
		);
		expect(r).toEqual({ error: "timeout", message: "search timed out" });
		const pid = Number(await readFile(join(stubDir, "pid"), "utf8"));
		await vi.waitFor(() => {
			expect(() => process.kill(pid, 0)).toThrow();
		});
	});

	it("ignores RIPGREP_CONFIG_PATH", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const confDir = await mkdtemp(join(tmpdir(), "rg-conf-"));
		dirs.push(confDir);
		const conf = join(confDir, "rgrc");
		await writeFile(conf, "--max-count=0\n");
		vi.stubEnv("RIPGREP_CONFIG_PATH", conf);
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.total).toBe(1);
	});

	it("returns bad_args for a pattern containing a newline", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const r = await search(env, { pattern: "a\nb", ref: "head" });
		expect(r).toMatchObject({ error: "bad_args" });
	});

	it("returns bad_args for a malformed glob", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const r = await search(env, { pattern: "x", ref: "head", glob: "[" });
		expect(r).toMatchObject({ error: "bad_args" });
	});

	it("returns tool_failed when ripgrep exits 2 with an unrelated message", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		await stubRg(
			"echo 'permission denied reading /home/x/.globrc' >&2\nexit 2",
		);
		const r = await search(env, { pattern: "x", ref: "head" });
		expect(r).toEqual({
			error: "tool_failed",
			message: "ripgrep failed",
			detail: "permission denied reading /home/x/.globrc",
		});
	});

	it("notes that no files were searched when no glob was given", async () => {
		const { env } = await setup({ ".serena/m.md": "needle\n" });
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.total).toBe(0);
		expect(page.notes).toContain("no files were searched");
	});

	it("caps stderr kept from ripgrep at 8 KiB", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		await stubRg("head -c 100000 /dev/zero | tr '\\0' 'e' >&2\nexit 2");
		const r = await search(env, { pattern: "x", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
		expect((r as { detail: string }).detail).toHaveLength(8192);
	});

	it("skips a ripgrep line longer than 1 MiB and notes it", async () => {
		const { env } = await setup({
			"a-huge.txt": `needle${"x".repeat(1.5 * 1024 * 1024)}\n`,
			"b.txt": "needle\n",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["b.txt"]);
		expect(page.notes).toContain("1 lines skipped: longer than 1 MiB");
	});

	it("skips a 32 MiB ripgrep line without buffering it and keeps the other matches", async () => {
		const { env } = await setup({
			"a-huge.txt": `needle${"x".repeat(32 * 1024 * 1024)}\n`,
			"b.txt": "needle\n",
			"c.txt": "needle",
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["b.txt", "c.txt"]);
		expect(page.notes).toContain("1 lines skipped: longer than 1 MiB");
	});

	it("rejects a ref other than head or base", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const r = await search(env, {
			pattern: "needle",
			ref: "main" as unknown as "head",
		});
		expect(r).toMatchObject({ error: "bad_args" });
	});

	it("does not follow a symlink to a file or a directory", async () => {
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		dirs.push(outside);
		await writeFile(join(outside, "secret.txt"), "needle\n");
		const { env } = await setup({ "keep.txt": "needle\n" }, {});
		const linked = await makeFixtureRepo(
			{ "keep.txt": "needle\n" },
			{
				symlinks: {
					"link.txt": join(outside, "secret.txt"),
					linkdir: outside,
				},
			},
		);
		dirs.push(linked.dir);
		const ws: Workspace = { ...env.ws, headRoot: linked.dir };
		const page = await ok(search({ ws }, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["keep.txt"]);
	});

	it("hides excluded paths and does not count their matches toward the cap", async () => {
		const { env } = await setup(
			{
				"a-secret.txt": "needle\n".repeat(6000),
				"b.txt": "needle\n",
			},
			{ excluded: (path) => path === "a-secret.txt" },
		);
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["b.txt"]);
		expect(page.total).toBe(1);
		expect(page.total_exact).toBe(true);
	});

	it.each([
		"node_modules/**",
		"*.js",
		".serena/**",
		".git/**",
	])("cannot re-include node_modules, .serena or .git with the glob %s", async (glob) => {
		const { env } = await setup({
			"node_modules/x/i.js": "needle\n",
			".serena/m.js": "needle\n",
			"keep.js": "needle\n",
		});
		const page = await ok(
			search(env, { pattern: "needle|refs", ref: "head", glob }),
		);
		const paths = page.items.map((i) => i.path);
		expect(paths.filter((p) => /node_modules|\.serena|\.git/.test(p))).toEqual(
			[],
		);
	});

	it("breaks ties between files with equal match counts by path", async () => {
		const { env } = await setup({ "b.txt": "needle\n", "a.txt": "needle\n" });
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(Object.keys(page.per_file)).toEqual(["a.txt", "b.txt"]);
		expect(Object.keys(perFile([{ path: "b" }, { path: "a" }]))).toEqual([
			"a",
			"b",
		]);
	});

	it("returns tool_failed when ripgrep is not installed", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		vi.stubEnv("PATH", "");
		const r = await search(env, { pattern: "needle", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
		const failed = r as { message: string; detail?: string };
		expect(failed.message).toBe("could not run ripgrep");
		expect(failed.detail).toContain("ENOENT");
	});

	it("returns an empty page with a note when the glob matches no files", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const page = await ok(
			search(env, { pattern: "needle", ref: "head", glob: "*.zzz" }),
		);
		expect(page.total).toBe(0);
		expect(page.notes).toContain("no files matched the glob");
	});

	it.skipIf(process.getuid?.() === 0)(
		"keeps matches and notes the error when a file is unreadable",
		async () => {
			const { env, repo } = await setup({
				"a.txt": "needle\n",
				"b.txt": "needle\n",
			});
			await chmod(join(repo.dir, "b.txt"), 0o000);
			try {
				const page = await ok(search(env, { pattern: "needle", ref: "head" }));
				expect(page.items.map((i) => i.path)).toEqual(["a.txt"]);
				expect(page.notes).toContain(
					"ripgrep reported errors, results may be incomplete",
				);
				expect(page.notes.join(" ")).not.toContain(repo.dir);
				expect(page.notes.join(" ")).not.toContain("Permission denied");
			} finally {
				await chmod(join(repo.dir, "b.txt"), 0o644);
			}
		},
	);

	it("decodes a line with invalid UTF-8 using replacement characters", async () => {
		const { env, repo } = await setup({ "a.txt": "x\n" });
		await writeFile(
			join(repo.dir, "bad.txt"),
			Buffer.from([0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65, 0xff, 0x0a]),
		);
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.items[0]?.context).toBe("needle\uFFFD");
	});

	it.skipIf(process.platform === "darwin")(
		"notes matches skipped because the path is not valid UTF-8",
		async () => {
			const { env, repo } = await setup({ "a.txt": "needle\n" });
			await writeFile(
				Buffer.concat([
					Buffer.from(`${repo.dir}/bad`),
					Buffer.from([0xff]),
					Buffer.from(".txt"),
				]),
				"needle\n",
			);
			const page = await ok(search(env, { pattern: "needle", ref: "head" }));
			expect(page.items.map((i) => i.path)).toEqual(["a.txt"]);
			expect(page.notes.join(" ")).toContain("1 matches skipped");
		},
	);

	it("never splits a surrogate pair when cutting a long line", async () => {
		const { env } = await setup({
			"a.txt": `needle${"\u{1F600}".repeat(600)}\n`,
		});
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		const context = page.items[0]?.context ?? "";
		expect(Array.from(context)).toHaveLength(500);
		expect(context).not.toMatch(
			/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/,
		);
	});

	it("counts a line with several matches once", async () => {
		const { env } = await setup({ "a.txt": "needle needle needle\n" });
		const page = await ok(search(env, { pattern: "needle", ref: "head" }));
		expect(page.total).toBe(1);
	});

	it("kills the running ripgrep child and rethrows when aborted mid-run", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const stubDir = await stubRg(
			'echo $$ > "$(dirname "$0")/pid"\nexec sleep 30',
		);
		const controller = new AbortController();
		const startedAt = Date.now();
		const pending = search(
			{ ...env, signal: controller.signal },
			{ pattern: "needle", ref: "head" },
		);
		const settled = expect(pending).rejects.toMatchObject({
			name: "AbortError",
		});
		let pid = 0;
		for (let i = 0; i < 200 && pid === 0; i++) {
			pid =
				Number(await readFile(join(stubDir, "pid"), "utf8").catch(() => "0")) ||
				0;
			if (pid === 0) await new Promise((r) => setTimeout(r, 25));
		}
		expect(pid).toBeGreaterThan(0);
		controller.abort();
		await settled;
		expect(Date.now() - startedAt).toBeLessThan(10_000);
		await vi.waitFor(() => {
			expect(() => process.kill(pid, 0)).toThrow();
		});
	});
});
