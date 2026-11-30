import { execFile } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CacheContext, ensureCache, fetchPr } from "./cache.js";
import { computeDiff, parseNameStatus } from "./diff.js";
import { buildEnv } from "./env.js";
import { GitError, runGit } from "./git.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

const execFileAsync = promisify(execFile);

let origin: Origin;
let home: string;
let jobDir: string;
let ctx: CacheContext;

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "materialize-root-"));
	jobDir = join(home, "job", "nested");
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
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

async function prepare(
	baseFiles: Record<string, string>,
	headFiles: Record<string, string>,
	remove: string[] = [],
): Promise<{ mergeBase: string; headSha: string }> {
	const mergeBase = await origin.commit(baseFiles, "base");
	await origin.branch("feature", mergeBase);
	for (const path of remove) {
		await rmInOrigin(path);
	}
	const headSha = await origin.commit(headFiles, "head");
	await ensureCache(ctx);
	await fetchPr(ctx, { number: 1, headSha, baseSha: mergeBase });
	return { mergeBase, headSha };
}

async function rmInOrigin(path: string): Promise<void> {
	await rm(join(origin.dir, path));
}

describe("computeDiff", () => {
	it("lists added, modified, deleted files", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "keep.txt": "1\n", "gone.txt": "bye\n", "same.txt": "s\n" },
			{ "keep.txt": "2\n", "new.txt": "hi\n" },
			["gone.txt"],
		);
		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [],
			jobDir,
		});
		const byPath = Object.fromEntries(files.map((f) => [f.path, f]));
		expect(byPath["new.txt"]).toEqual({
			status: "A",
			path: "new.txt",
			oldPath: null,
		});
		expect(byPath["keep.txt"]?.status).toBe("M");
		expect(byPath["gone.txt"]?.status).toBe("D");
		expect(byPath["same.txt"]).toBeUndefined();
	});

	it("a rename exposes oldPath and the patch uses the same rename detection", async () => {
		const content = `${"line of content\n".repeat(20)}`;
		const { mergeBase, headSha } = await prepare(
			{ "old name.txt": content },
			{ "dir/new name.txt": content },
			["old name.txt"],
		);
		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [],
			jobDir,
		});
		expect(files).toEqual([
			{ status: "R", path: "dir/new name.txt", oldPath: "old name.txt" },
		]);
		const patch = await readFile(patchPath as string, "utf8");
		expect(patch).toContain("rename from old name.txt");
		expect(patch).toContain("rename to dir/new name.txt");
	});

	it("excluded paths appear in neither list nor patch", async () => {
		const { mergeBase, headSha } = await prepare(
			{
				"a.txt": "1\n",
				"pnpm-lock.yaml": "1\n",
				"x*.txt": "1\n",
				"xy.txt": "1\n",
			},
			{
				"a.txt": "2\n",
				"pnpm-lock.yaml": "2\n",
				"x*.txt": "2\n",
				"xy.txt": "2\n",
			},
		);
		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["pnpm-lock.yaml", "x*.txt"],
			jobDir,
		});
		expect(files.map((f) => f.path).sort()).toEqual(["a.txt", "xy.txt"]);
		const patch = await readFile(patchPath as string, "utf8");
		expect(patch).not.toContain("pnpm-lock.yaml");
		expect(patch).not.toContain("x*.txt");
		expect(patch).toContain("xy.txt");
	});

	it("round-trips paths with quotes, newlines and non-ASCII", async () => {
		const names = ['q"uote.txt', "new\nline.txt", "café ☃.txt"];
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			Object.fromEntries(names.map((n) => [n, "x\n"])),
		);
		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [],
			jobDir,
		});
		expect(files.map((f) => f.path).sort()).toEqual([...names].sort());
	});

	it("writes pr.patch under jobDir", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		const { patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [],
			jobDir,
		});
		expect(patchPath).toBe(join(jobDir, "pr.patch"));
		expect(await readFile(join(jobDir, "pr.patch"), "utf8")).toContain("+2");
	});

	it("more than 1000 exclusions skips the full patch", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		const excludePaths = Array.from(
			{ length: 1001 },
			(_, i) => `gen/f${i}.txt`,
		);
		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths,
			jobDir,
		});
		expect(patchPath).toBeNull();
		expect(files.map((f) => f.path)).toEqual(["a.txt"]);
	});

	it("rejects malformed shas", async () => {
		await expect(
			computeDiff(ctx, {
				mergeBase: "--output=x",
				headSha: "abc",
				excludePaths: [],
				jobDir,
			}),
		).rejects.toThrow(/invalid mergeBase/);
	});

	it("rejects an empty exclude path", async () => {
		await expect(
			computeDiff(ctx, {
				mergeBase: "a".repeat(40),
				headSha: "b".repeat(40),
				excludePaths: ["ok", ""],
				jobDir,
			}),
		).rejects.toThrow(/empty path/);
	});

	it("rejects an invalid headSha on its own", async () => {
		await expect(
			computeDiff(ctx, {
				mergeBase: "a".repeat(40),
				headSha: "--output=x",
				excludePaths: [],
				jobDir,
			}),
		).rejects.toThrow(/invalid headSha/);
	});

	it("removes a stale pr.patch when the patch is skipped", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		await mkdir(jobDir, { recursive: true });
		await writeFile(join(jobDir, "pr.patch"), "stale");
		const excludePaths = Array.from(
			{ length: 1001 },
			(_, i) => `gen/f${i}.txt`,
		);
		await computeDiff(ctx, { mergeBase, headSha, excludePaths, jobDir });
		await expect(stat(join(jobDir, "pr.patch"))).rejects.toThrow();
	});

	it("replaces an existing pr.patch and leaves no temp files", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		await mkdir(jobDir, { recursive: true });
		await writeFile(join(jobDir, "pr.patch"), "stale");
		await computeDiff(ctx, { mergeBase, headSha, excludePaths: [], jobDir });
		expect(await readFile(join(jobDir, "pr.patch"), "utf8")).toContain("+2");
		expect(await readdir(jobDir)).toEqual(["pr.patch"]);
	});

	it("exactly 1000 exclusions still produces the patch", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		const excludePaths = Array.from(
			{ length: 1000 },
			(_, i) => `gen/f${i}.txt`,
		);
		const { patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths,
			jobDir,
		});
		expect(patchPath).toBe(join(jobDir, "pr.patch"));
	});

	it("treats an exclude path starting with ':(' literally", async () => {
		const { mergeBase, headSha } = await prepare(
			{ ":(top)x.txt": "1\n", "b.txt": "1\n" },
			{ ":(top)x.txt": "2\n", "b.txt": "2\n" },
		);
		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [":(top)x.txt"],
			jobDir,
		});
		expect(files.map((f) => f.path)).toEqual(["b.txt"]);
	});

	it("reports a type change as T", async () => {
		const { mergeBase } = await prepare({ l: "target\n" }, {});
		await rm(join(origin.dir, "l"));
		await symlink("elsewhere", join(origin.dir, "l"));
		const typed = await origin.commit({}, "typechange");
		await fetchPr(ctx, { number: 2, headSha: typed, baseSha: mergeBase });
		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha: typed,
			excludePaths: [],
			jobDir,
		});
		expect(files).toEqual([{ status: "T", path: "l", oldPath: null }]);
	});

	it.each([
		["empty", ""],
		["the repo root", "."],
		["absolute", "/etc/secret-token"],
		["a parent segment", "dir/../secret-token"],
		["a leading parent segment", "../secret-token"],
		["a NUL", "secret-token\0x"],
		["a newline", "secret-token\nx"],
		["over 4096 bytes", `secret-token${"x".repeat(4100)}`],
		["a leading ./ segment", "./secret-token"],
		["a middle . segment", "a/./secret-token"],
		["an empty middle segment", "a//secret-token"],
		["a double trailing slash", "secret-token//"],
	])("rejects an exclude path that is %s without echoing it", async (_n, bad) => {
		const err = await computeDiff(ctx, {
			mergeBase: "a".repeat(40),
			headSha: "b".repeat(40),
			excludePaths: ["ok", bad],
			jobDir,
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(Error);
		expect((err as Error).message).toMatch(/invalid excludePaths/);
		expect((err as Error).message).not.toContain("secret-token");
	});

	it("keeps exclusions out of argv for the name-status call above 1000", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n", "dir/x.txt": "1\n", "other.txt": "1\n" },
			{ "a.txt": "2\n", "dir/x.txt": "2\n", "other.txt": "2\n" },
		);
		const shimDir = await mkdtemp(join(tmpdir(), "diff-shim-"));
		const log = join(shimDir, "argc.log");
		const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
		await writeFile(
			join(shimDir, "git"),
			`#!/bin/sh\necho $# >> "${log}"\nexec ${realGit} "$@"\n`,
		);
		await chmod(join(shimDir, "git"), 0o755);
		const env = { ...ctx.env, PATH: `${shimDir}:${ctx.env.PATH}` };
		const junk = Array.from({ length: 1000 }, (_, i) => `gen/f${i}.txt`);

		const small = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["dir", "other.txt"],
			jobDir,
		});
		const big = await computeDiff(
			{ ...ctx, env },
			{
				mergeBase,
				headSha,
				excludePaths: ["dir", "other.txt", ...junk],
				jobDir,
			},
		);

		const argcs = (await readFile(log, "utf8")).trim().split("\n").map(Number);
		await rm(shimDir, { recursive: true, force: true });
		expect(Math.max(...argcs)).toBeLessThan(100);
		expect(big.patchPath).toBeNull();
		expect(big.files).toEqual(small.files);
		expect(big.files.map((f) => f.path)).toEqual(["a.txt"]);
	});

	it.each([
		["a status without a path", "M\0"],
		["a rename with one path", "R100\0old\0"],
		["a status with no paths at all", "R100\0"],
		["data with no trailing NUL", "M\0a.txt"],
		["an empty status", "\0a.txt\0"],
	])("parseNameStatus rejects %s", (_n, raw) => {
		expect(() => parseNameStatus(raw)).toThrow(/malformed name-status output/);
	});

	it("parseNameStatus parses empty output and mixed entries", () => {
		expect(parseNameStatus("")).toEqual([]);
		expect(parseNameStatus("M\0a\0R087\0old\0new\0A\0b\0")).toEqual([
			{ status: "M", path: "a", oldPath: null },
			{ status: "R", path: "new", oldPath: "old" },
			{ status: "A", path: "b", oldPath: null },
		]);
	});

	it("a failed patch rename leaves no temp file and rethrows", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		await mkdir(join(jobDir, "pr.patch", "blocker"), { recursive: true });

		await expect(
			computeDiff(ctx, { mergeBase, headSha, excludePaths: [], jobDir }),
		).rejects.toThrow();

		expect(await readdir(jobDir)).toEqual(["pr.patch"]);
	});

	it("concurrent computeDiff calls into one jobDir do not collide", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);

		const results = await Promise.all(
			Array.from({ length: 4 }, () =>
				computeDiff(ctx, { mergeBase, headSha, excludePaths: [], jobDir }),
			),
		);

		expect(results.every((r) => r.patchPath === join(jobDir, "pr.patch"))).toBe(
			true,
		);
		expect(await readdir(jobDir)).toEqual(["pr.patch"]);
	});

	it("creates jobDir 0700 and pr.patch 0600", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);

		await computeDiff(ctx, { mergeBase, headSha, excludePaths: [], jobDir });

		expect((await stat(jobDir)).mode & 0o777).toBe(0o700);
		expect((await stat(join(jobDir, "pr.patch"))).mode & 0o777).toBe(0o600);
	});

	it("a rename followed by a modify and an add keeps every entry aligned", async () => {
		const content = "line of content\n".repeat(20);
		const { mergeBase, headSha } = await prepare(
			{ "old.txt": content, "m.txt": "1\n" },
			{ "new.txt": content, "m.txt": "2\n", "z.txt": "added\n" },
			["old.txt"],
		);

		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [],
			jobDir,
		});

		expect(files).toEqual([
			{ status: "M", path: "m.txt", oldPath: null },
			{ status: "R", path: "new.txt", oldPath: "old.txt" },
			{ status: "A", path: "z.txt", oldPath: null },
		]);
	});

	it("an edited rename keeps status R with its old path", async () => {
		const lines = Array.from({ length: 30 }, (_, i) => `line ${i}\n`);
		const edited = [...lines.slice(0, 29), "changed\n"].join("");
		const { mergeBase, headSha } = await prepare(
			{ "old.txt": lines.join("") },
			{ "new.txt": edited },
			["old.txt"],
		);

		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [],
			jobDir,
		});

		expect(files).toEqual([
			{ status: "R", path: "new.txt", oldPath: "old.txt" },
		]);
		expect(await readFile(patchPath as string, "utf8")).toMatch(
			/similarity index \d+%/,
		);
	});

	it("a rename whose source is excluded shows as an added file", async () => {
		const content = "line of content\n".repeat(20);
		const { mergeBase, headSha } = await prepare(
			{ "old.txt": content },
			{ "new.txt": content },
			["old.txt"],
		);

		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["old.txt"],
			jobDir,
		});

		expect(files).toEqual([{ status: "A", path: "new.txt", oldPath: null }]);
	});

	it("a directory exclusion removes everything under it", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "dir/x.txt": "1\n", "dir/sub/y.txt": "1\n", "keep.txt": "1\n" },
			{ "dir/x.txt": "2\n", "dir/sub/y.txt": "2\n", "keep.txt": "2\n" },
		);

		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["dir"],
			jobDir,
		});

		expect(files.map((f) => f.path)).toEqual(["keep.txt"]);
		expect(await readFile(patchPath as string, "utf8")).not.toContain("dir/");
	});

	it("never runs an external diff driver or textconv", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n" },
			{ "a.txt": "2\n" },
		);
		const gitDir = ctx.layout.cacheDir(ctx.repoId);
		const extMarker = join(home, "external-ran");
		const convMarker = join(home, "textconv-ran");
		const ext = join(home, "ext.sh");
		const conv = join(home, "conv.sh");
		await writeFile(ext, `#!/bin/sh\necho x >> "${extMarker}"\nexit 0\n`);
		await writeFile(conv, `#!/bin/sh\necho x >> "${convMarker}"\ncat "$1"\n`);
		await chmod(ext, 0o755);
		await chmod(conv, 0o755);
		await mkdir(join(gitDir, "info"), { recursive: true });
		await writeFile(join(gitDir, "info", "attributes"), "*.txt diff=probe\n");
		const env = {
			...ctx.env,
			GIT_CONFIG_COUNT: "2",
			GIT_CONFIG_KEY_0: "diff.external",
			GIT_CONFIG_VALUE_0: ext,
			GIT_CONFIG_KEY_1: "diff.probe.textconv",
			GIT_CONFIG_VALUE_1: conv,
		};
		await runGit(["diff", "--ext-diff", "--textconv", mergeBase, headSha], {
			gitDir,
			env,
		});
		await runGit(["diff", "--no-ext-diff", "--textconv", mergeBase, headSha], {
			gitDir,
			env,
		});
		await stat(extMarker);
		await stat(convMarker);
		await rm(extMarker);
		await rm(convMarker);

		await computeDiff(
			{ ...ctx, env },
			{ mergeBase, headSha, excludePaths: [], jobDir },
		);

		await expect(stat(extMarker)).rejects.toThrow();
		await expect(stat(convMarker)).rejects.toThrow();
	});

	it("a diff with no changes yields no files and an empty patch", async () => {
		const { mergeBase } = await prepare({ "a.txt": "1\n" }, {});

		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha: mergeBase,
			excludePaths: [],
			jobDir,
		});

		expect(files).toEqual([]);
		expect(await readFile(patchPath as string, "utf8")).toBe("");
	});

	it("excluding every changed file yields an empty list", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n", "b.txt": "1\n" },
			{ "a.txt": "2\n", "b.txt": "2\n" },
		);

		const { files, patchPath } = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["a.txt", "b.txt"],
			jobDir,
		});

		expect(files).toEqual([]);
		expect(await readFile(patchPath as string, "utf8")).toBe("");
	});

	it("reports a mode-only change as M", async () => {
		const { mergeBase } = await prepare({ "run.sh": "echo hi\n" }, {});
		await chmod(join(origin.dir, "run.sh"), 0o755);
		const head = await origin.commit({}, "chmod");
		await fetchPr(ctx, { number: 3, headSha: head, baseSha: mergeBase });

		const { files } = await computeDiff(ctx, {
			mergeBase,
			headSha: head,
			excludePaths: [],
			jobDir,
		});

		expect(files).toEqual([{ status: "M", path: "run.sh", oldPath: null }]);
	});

	it("rejects with GitError for a well-formed sha that does not exist", async () => {
		const { mergeBase } = await prepare({ "a.txt": "1\n" }, {});

		await expect(
			computeDiff(ctx, {
				mergeBase,
				headSha: "c".repeat(40),
				excludePaths: [],
				jobDir,
			}),
		).rejects.toBeInstanceOf(GitError);
	});

	it.each([
		[
			"the old path",
			["old.txt"],
			[{ status: "A", path: "new.txt", oldPath: null }],
		],
		[
			"the new path",
			["new.txt"],
			[{ status: "D", path: "old.txt", oldPath: null }],
		],
		["both paths", ["old.txt", "new.txt"], []],
	])("above 1000 exclusions a rename with %s excluded matches git", async (_n, excluded, expected) => {
		const content = "line of content\n".repeat(20);
		const { mergeBase, headSha } = await prepare(
			{ "old.txt": content },
			{ "new.txt": content },
			["old.txt"],
		);
		const junk = Array.from({ length: 1000 }, (_, i) => `gen/f${i}.txt`);

		const small = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: excluded,
			jobDir,
		});
		const big = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [...excluded, ...junk],
			jobDir,
		});

		expect(small.files).toEqual(expected);
		expect(big.files).toEqual(expected);
	});

	it("allows one trailing slash on a directory exclusion in both modes", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "dir/x.txt": "1\n", "keep.txt": "1\n" },
			{ "dir/x.txt": "2\n", "keep.txt": "2\n" },
		);
		const junk = Array.from({ length: 1000 }, (_, i) => `gen/f${i}.txt`);

		const small = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["dir/"],
			jobDir,
		});
		const big = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["dir/", ...junk],
			jobDir,
		});

		expect(small.files.map((f) => f.path)).toEqual(["keep.txt"]);
		expect(big.files.map((f) => f.path)).toEqual(["keep.txt"]);
	});

	it.each([
		[
			"the old directory",
			["dirA/"],
			[{ status: "A", path: "dirB/x.txt", oldPath: null }],
		],
		["both directories", ["dirA/", "dirB/"], []],
	])("a rename across directories with %s excluded matches git in both modes", async (_n, excluded, expected) => {
		const content = "line of content\n".repeat(20);
		const { mergeBase, headSha } = await prepare(
			{ "dirA/x.txt": content },
			{ "dirB/x.txt": content },
			["dirA/x.txt"],
		);
		const junk = Array.from({ length: 1000 }, (_, i) => `gen/f${i}.txt`);

		const small = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: excluded,
			jobDir,
		});
		const big = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: [...excluded, ...junk],
			jobDir,
		});

		expect(small.files).toEqual(expected);
		expect(big.files).toEqual(expected);
	});

	it("falls back to the JS filter when exclude text exceeds the argv budget", async () => {
		const { mergeBase, headSha } = await prepare(
			{ "a.txt": "1\n", "dir/x.txt": "1\n" },
			{ "a.txt": "2\n", "dir/x.txt": "2\n" },
		);
		const bulky = Array.from(
			{ length: 50 },
			(_, i) => `gen/${i}/${"x".repeat(4000)}`,
		);
		const small = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["dir"],
			jobDir,
		});

		const big = await computeDiff(ctx, {
			mergeBase,
			headSha,
			excludePaths: ["dir", ...bulky],
			jobDir,
		});

		expect(big.patchPath).toBeNull();
		expect(big.files).toEqual(small.files);
		expect(big.files.map((f) => f.path)).toEqual(["a.txt"]);
	});
});
