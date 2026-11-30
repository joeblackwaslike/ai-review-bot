import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CacheContext, ensureCache } from "./cache.js";
import { buildEnv } from "./env.js";
import { layoutFor } from "./paths.js";
import { searchText, withBaseWorktree } from "./ripgrep.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { createWorktree } from "./worktree.js";

let origin: Origin;
let home: string;
let ctx: CacheContext;
let sha: string;
let wt: string;

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

async function setup(files: Record<string, string | Buffer>): Promise<void> {
	sha = await origin.commit(files, "base");
	await ensureCache(ctx);
	wt = (await createWorktree(ctx, sha)).path;
}

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "materialize-rg-"));
	const layout = layoutFor(join(home, "root"));
	ctx = {
		layout,
		env: buildEnv({
			home,
			root: layout.root,
			extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		}),
		repoId: 7,
		url: origin.url,
		defaultBranch: "main",
	};
});

afterEach(async () => {
	for (const dir of shimDirs.splice(0)) {
		await rm(dir, { recursive: true, force: true });
	}
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

const paths = (r: { matches: { path: string }[] }) =>
	r.matches.map((m) => m.path).sort();

describe("searchText", () => {
	it("finds a tracked file hidden by .gitignore, .ignore and .rgignore", async () => {
		await origin.commit(
			{
				"hidden-a.txt": "needle\n",
				"hidden-b.txt": "needle\n",
				"hidden-c.txt": "needle\n",
				"visible.txt": "needle\n",
			},
			"files",
		);
		await origin.commit(
			{
				".gitignore": "hidden-a.txt\n",
				".ignore": "hidden-b.txt\n",
				".rgignore": "hidden-c.txt\n",
			},
			"ignores",
		);
		await setup({ ".keep": "x\n" });
		const result = await searchText(wt, "needle", { env: ctx.env });
		expect(paths(result)).toEqual([
			"hidden-a.txt",
			"hidden-b.txt",
			"hidden-c.txt",
			"visible.txt",
		]);
		expect(result.matches[0]).toMatchObject({ line: 1, text: "needle" });
		expect(result.truncated).toBe(false);
	});

	it("does not follow symlinks", async () => {
		const outside = await mkdtemp(join(tmpdir(), "materialize-outside-"));
		try {
			await writeFile(join(outside, "secret.txt"), "TOPSECRET\n");
			await symlink(join(outside, "secret.txt"), join(origin.dir, "link.txt"));
			await setup({ "real.txt": "plain\n" });
			await symlink(join(outside, "secret.txt"), join(wt, "late-file"));
			await symlink(outside, join(wt, "late-dir"));

			const secret = await searchText(wt, "TOPSECRET", { env: ctx.env });
			expect(secret.matches).toEqual([]);

			const asText = await searchText(wt, "secret\\.txt", { env: ctx.env });
			expect(paths(asText)).toEqual(["link.txt"]);
		} finally {
			await rm(outside, { recursive: true, force: true });
		}
	});

	it("skips node_modules and .serena", async () => {
		await setup({
			"src/a.txt": "needle\n",
			"node_modules/pkg/i.txt": "needle\n",
			"src/node_modules/x.txt": "needle\n",
		});
		await mkdir(join(wt, ".serena"), { recursive: true });
		await writeFile(join(wt, ".serena/cache.txt"), "needle\n");
		await mkdir(join(wt, ".git-ish"), { recursive: true });
		await writeFile(join(wt, ".git-ish/k.txt"), "needle\n");
		const result = await searchText(wt, "needle", { env: ctx.env });
		expect(paths(result)).toEqual([".git-ish/k.txt", "src/a.txt"]);
	});

	it("caps matches and sets truncated", async () => {
		await setup({ "many.txt": "hit\n".repeat(50) });
		const result = await searchText(wt, "hit", {
			env: ctx.env,
			maxMatches: 10,
		});
		expect(result.matches).toHaveLength(10);
		expect(result.truncated).toBe(true);
	});

	it("caps output bytes and sets truncated", async () => {
		await setup({ "many.txt": "hit\n".repeat(5000) });
		const result = await searchText(wt, "hit", {
			env: ctx.env,
			maxBytes: 4096,
			maxMatches: 100000,
		});
		expect(result.truncated).toBe(true);
		expect(result.matches.length).toBeLessThan(5000);
	});

	it("pattern starting with '-' is treated as a pattern", async () => {
		await setup({ "a.txt": "x --flag y\n" });
		const result = await searchText(wt, "--flag", { env: ctx.env });
		expect(paths(result)).toEqual(["a.txt"]);
	});

	it("treats the pattern as a regex by default and literal with fixedStrings", async () => {
		await setup({ "a.txt": "a.c\nabc\n" });
		const regex = await searchText(wt, "a.c", { env: ctx.env });
		expect(regex.matches.map((m) => m.line)).toEqual([1, 2]);
		const fixed = await searchText(wt, "a.c", {
			env: ctx.env,
			fixedStrings: true,
		});
		expect(fixed.matches.map((m) => m.line)).toEqual([1]);
	});

	it("returns no matches without error when rg exits 1", async () => {
		await setup({ "a.txt": "x\n" });
		const result = await searchText(wt, "absent", { env: ctx.env });
		expect(result).toEqual({ matches: [], truncated: false });
	});

	it("throws on an invalid regex with the stderr tail", async () => {
		await setup({ "a.txt": "x\n" });
		await expect(searchText(wt, "(", { env: ctx.env })).rejects.toThrow(
			/rg failed/,
		);
	});

	it("rejects empty, oversized and NUL patterns", async () => {
		await setup({ "a.txt": "x\n" });
		await expect(searchText(wt, "", { env: ctx.env })).rejects.toThrow(
			/pattern/,
		);
		await expect(
			searchText(wt, "a".repeat(4097), { env: ctx.env }),
		).rejects.toThrow(/pattern/);
		await expect(searchText(wt, "a\0b", { env: ctx.env })).rejects.toThrow(
			/pattern/,
		);
	});

	it("truncates long lines", async () => {
		await setup({ "long.txt": `${"x".repeat(5000)}\n` });
		const result = await searchText(wt, "x", { env: ctx.env });
		expect(result.matches[0]?.text.length).toBeLessThanOrEqual(500);
	});

	it("skips non-UTF-8 paths and decodes byte lines", async () => {
		await setup({ "a.txt": "x\n" });
		const events = [
			{
				type: "match",
				data: {
					path: { bytes: Buffer.from([0x62, 0xff]).toString("base64") },
					lines: { text: "x\n" },
					line_number: 1,
				},
			},
			{
				type: "match",
				data: {
					path: { text: "ok.txt" },
					lines: { bytes: Buffer.from("hello\n").toString("base64") },
					line_number: 4,
				},
			},
			{ type: "summary", data: {} },
		];
		const script = `#!/bin/sh\ncat <<'EOF'\n${events.map((e) => JSON.stringify(e)).join("\n")}\nEOF\n`;
		const env = { ...ctx.env, PATH: await shimPath(script) };
		const result = await searchText(wt, "x", { env });
		expect(result.matches).toEqual([
			{ path: "ok.txt", line: 4, text: "hello" },
		]);
	});

	it("kills rg on timeout", async () => {
		await setup({ "a.txt": "x\n" });
		const slowEnv = {
			...ctx.env,
			PATH: await shimPath("#!/bin/sh\nexec sleep 30\n"),
		};
		await expect(
			searchText(wt, "x", { env: slowEnv, timeoutMs: 300 }),
		).rejects.toThrow(/timed out/);
	});
});

const shimDirs: string[] = [];

async function shimPath(script: string): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "materialize-shim-"));
	shimDirs.push(dir);
	await writeFile(join(dir, "rg"), script, { mode: 0o755 });
	return `${dir}:${process.env.PATH ?? ""}`;
}

describe("withBaseWorktree", () => {
	it("checks out the merge base and removes it afterwards", async () => {
		await setup({ "a.txt": "needle\n" });
		const jobDir = ctx.layout.jobDir("run-1");
		let seen = "";
		const result = await withBaseWorktree(
			ctx,
			{ mergeBase: sha, jobDir },
			async (path) => {
				seen = path;
				const found = await searchText(path, "needle", { env: ctx.env });
				return paths(found);
			},
		);
		expect(result).toEqual(["a.txt"]);
		expect(seen).toBe(join(jobDir, "base"));
		expect(await exists(seen)).toBe(false);
	});

	it("removes the worktree even when fn throws", async () => {
		await setup({ "a.txt": "x\n" });
		const jobDir = ctx.layout.jobDir("run-2");
		let seen = "";
		await expect(
			withBaseWorktree(ctx, { mergeBase: sha, jobDir }, async (path) => {
				seen = path;
				expect(await exists(path)).toBe(true);
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		expect(await exists(seen)).toBe(false);
		const listing = execFileSync(
			"git",
			["--git-dir", ctx.layout.cacheDir(ctx.repoId), "worktree", "list"],
			{ env: ctx.env },
		).toString();
		expect(listing).not.toContain("run-2");
	});

	it("rejects a bad sha and a jobDir outside the layout", async () => {
		await setup({ "a.txt": "x\n" });
		await expect(
			withBaseWorktree(
				ctx,
				{ mergeBase: "--upload-pack=x", jobDir: ctx.layout.jobDir("r") },
				async () => 1,
			),
		).rejects.toThrow(/mergeBase/);
		await expect(
			withBaseWorktree(
				ctx,
				{ mergeBase: sha, jobDir: join(home, "elsewhere") },
				async () => 1,
			),
		).rejects.toThrow(/jobDir/);
	});
});
