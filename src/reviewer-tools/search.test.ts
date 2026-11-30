import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { search } from "./search.js";
import type { Workspace } from "./types.js";

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

async function setup(
	files: Record<string, string>,
	over: Partial<Workspace> = {},
	second?: Record<string, string | null>,
) {
	const repo = await makeFixtureRepo(files, { second });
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

	it("searches the base root for ref base", async () => {
		const { env, repo } = await setup(
			{ "a.txt": "needle\n" },
			{ headRoot: "/nonexistent-head" },
		);
		const page = await ok(search(env, { pattern: "needle", ref: "base" }));
		expect(page.items).toHaveLength(1);
		expect(repo.baseSha).toBeTruthy();
	});

	it("returns tool_failed when the search is aborted", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const controller = new AbortController();
		controller.abort();
		const r = await search(
			{ ...env, signal: controller.signal },
			{ pattern: "needle", ref: "head" },
		);
		expect(r).toMatchObject({ error: "tool_failed" });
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
				expect(page.notes.join(" ")).toContain("incomplete");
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

	it("kills the running ripgrep child when aborted mid-run", async () => {
		const { env } = await setup({ "a.txt": "needle\n" });
		const stubDir = await mkdtemp(join(tmpdir(), "rg-stub-"));
		dirs.push(stubDir);
		const pidFile = join(stubDir, "pid");
		const stub = join(stubDir, "rg");
		await writeFile(
			stub,
			'#!/bin/sh\necho $$ > "$RG_PIDFILE"\nexec sleep 30\n',
		);
		await chmod(stub, 0o755);
		const savedPath = process.env.PATH;
		process.env.PATH = `${stubDir}:${savedPath}`;
		process.env.RG_PIDFILE = pidFile;
		try {
			const controller = new AbortController();
			const startedAt = Date.now();
			const pending = search(
				{ ...env, signal: controller.signal },
				{ pattern: "needle", ref: "head" },
			);
			let pid = 0;
			for (let i = 0; i < 200 && pid === 0; i++) {
				pid = Number(await readFile(pidFile, "utf8").catch(() => "0")) || 0;
				if (pid === 0) await new Promise((r) => setTimeout(r, 25));
			}
			expect(pid).toBeGreaterThan(0);
			controller.abort();
			expect(await pending).toMatchObject({ error: "tool_failed" });
			expect(Date.now() - startedAt).toBeLessThan(10_000);
			let alive = true;
			for (let i = 0; i < 40 && alive; i++) {
				try {
					process.kill(pid, 0);
					await new Promise((r) => setTimeout(r, 50));
				} catch (err) {
					alive = (err as NodeJS.ErrnoException).code !== "ESRCH";
				}
			}
			expect(alive).toBe(false);
		} finally {
			process.env.PATH = savedPath;
			delete process.env.RG_PIDFILE;
		}
	});
});
