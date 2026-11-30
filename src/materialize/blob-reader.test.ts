import { execFile } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type BlobReader, createGitBlobReader } from "./blob-reader.js";
import { type CacheContext, ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";

const execFileAsync = promisify(execFile);

let origin: Origin;
let home: string;
let ctx: CacheContext;
let gitDir: string;
const readers: BlobReader[] = [];

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "blob-reader-root-"));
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
	gitDir = layout.cacheDir(ctx.repoId);
});

afterEach(async () => {
	await Promise.all(readers.splice(0).map((r) => r.aclose()));
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

function open(
	opts: {
		poolSize?: number;
		maxBytes?: number;
		env?: Record<string, string>;
	} = {},
): BlobReader {
	const reader = createGitBlobReader({
		gitDir,
		env: opts.env ?? ctx.env,
		poolSize: opts.poolSize,
		maxBytes: opts.maxBytes,
	});
	readers.push(reader);
	return reader;
}

async function prepare(
	headFiles: Record<string, string | Buffer>,
	baseFiles: Record<string, string | Buffer> = { "a.txt": "base a\n" },
): Promise<{ base: string; head: string }> {
	const base = await origin.commit(baseFiles, "base");
	await ensureCache(ctx);
	await origin.branch("feature", base);
	const head = await origin.commit(headFiles, "head");
	await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });
	return { base, head };
}

async function childPids(): Promise<number[]> {
	const escaped = gitDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	try {
		const { stdout } = await execFileAsync("pgrep", [
			"-f",
			"--",
			`--git-dir=${escaped} cat-file --batch`,
		]);
		return stdout.split("\n").filter(Boolean).map(Number);
	} catch {
		return [];
	}
}

describe("createGitBlobReader", () => {
	it("reads a text blob on head and on base", async () => {
		const { base, head } = await prepare({ "a.txt": "head a\n" });
		const reader = open();

		const onHead = await reader.read(head, "a.txt");
		const onBase = await reader.read(base, "a.txt");

		expect(onHead).toMatchObject({
			type: "blob",
			size: 7,
			binary: false,
			lfsPointer: false,
			truncated: false,
		});
		expect(onHead?.content?.toString("utf8")).toBe("head a\n");
		expect(onBase?.content?.toString("utf8")).toBe("base a\n");
		expect(onHead?.oid).toMatch(/^[0-9a-f]{40,64}$/);
	});

	it("returns null for a missing path", async () => {
		const { head } = await prepare({ "b.txt": "b" });
		const reader = open();

		expect(await reader.read(head, "nope.txt")).toBeNull();
		expect((await reader.read(head, "b.txt"))?.content?.toString()).toBe("b");
	});

	it("returns tree result without content for a directory", async () => {
		const { head } = await prepare({ "dir/x.txt": "x" });
		const result = await open().read(head, "dir");

		expect(result).toMatchObject({
			type: "tree",
			content: null,
			truncated: false,
		});
		expect(result?.size).toBeGreaterThan(0);
	});

	it("returns commit result for a submodule gitlink", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		const tree = (
			await runGit(["mktree"], {
				cwd: origin.dir,
				env: origin.env,
				input: Buffer.from(`160000 commit ${base}\tsub\n`),
			})
		).stdout
			.toString("utf8")
			.trim();
		const head = (
			await runGit(["commit-tree", tree, "-p", base, "-m", "gitlink"], {
				cwd: origin.dir,
				env: origin.env,
			})
		).stdout
			.toString("utf8")
			.trim();
		await origin.setRef("refs/heads/sm", head);
		await ensureCache(ctx);
		await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });

		const result = await open().read(head, "sub");

		expect(result).toMatchObject({ type: "commit", oid: base, content: null });
	});

	it("flags binary when a NUL appears in the first 8 KB", async () => {
		const bin = Buffer.alloc(100, 65);
		bin[50] = 0;
		const { head } = await prepare({ "bin.dat": bin });

		const result = await open().read(head, "bin.dat");

		expect(result).toMatchObject({ binary: true, content: null, size: 100 });
	});

	it("does not flag binary when the NUL is past the first 8 KB", async () => {
		const buf = Buffer.alloc(9000, 65);
		buf[8500] = 0;
		const { head } = await prepare({ "late.dat": buf });

		const result = await open().read(head, "late.dat");

		expect(result?.binary).toBe(false);
		expect(result?.content?.length).toBe(9000);
	});

	it("flags an LFS pointer by its version line and returns no content", async () => {
		const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 5\n`;
		const { head } = await prepare({ "big.bin": pointer });

		const result = await open().read(head, "big.bin");

		expect(result).toMatchObject({
			lfsPointer: true,
			content: null,
			binary: false,
		});
	});

	it("oversize blob returns truncated and the next read is still correct", async () => {
		const { head } = await prepare({
			"big.txt": "x".repeat(3000),
			"small.txt": "still in sync",
		});
		const reader = open({ poolSize: 1, maxBytes: 1024 });

		const big = await reader.read(head, "big.txt");
		const small = await reader.read(head, "small.txt");

		expect(big).toMatchObject({ truncated: true, content: null, size: 3000 });
		expect(small?.content?.toString()).toBe("still in sync");
		expect(await childPids()).toHaveLength(1);
	});

	it("blob at exactly maxBytes is not truncated", async () => {
		const { head } = await prepare({ "edge.txt": "y".repeat(1024) });

		const result = await open({ maxBytes: 1024 }).read(head, "edge.txt");

		expect(result?.truncated).toBe(false);
		expect(result?.content?.length).toBe(1024);
	});

	it("rejects absolute paths, '..' segments and '.git/' prefix without spawning", async () => {
		const { head } = await prepare({ "a.txt": "a" });
		const reader = open();

		expect(await reader.read(head, "/etc/passwd")).toBeNull();
		expect(await reader.read(head, "../a.txt")).toBeNull();
		expect(await reader.read(head, "dir/../a.txt")).toBeNull();
		expect(await reader.read(head, ".git/config")).toBeNull();
		expect(await reader.read(head, ".git")).toBeNull();
		expect(await reader.read(head, "./a.txt")).toBeNull();
		expect(await childPids()).toEqual([]);
	});

	it("path with a newline reads correctly", async () => {
		const { head } = await prepare({ "we\nird.txt": "newline name" });

		const result = await open().read(head, "we\nird.txt");

		expect(result?.content?.toString()).toBe("newline name");
	});

	it("path starting with '-' reads correctly", async () => {
		const { head } = await prepare({ "-dash.txt": "dash name" });

		const result = await open().read(head, "-dash.txt");

		expect(result?.content?.toString()).toBe("dash name");
	});

	it("respawns once after the child is killed and the read succeeds", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const reader = open({ poolSize: 1 });
		await reader.read(head, "a.txt");
		const [oldPid] = await childPids();
		process.kill(oldPid as number, "SIGKILL");

		const result = await reader.read(head, "a.txt");

		expect(result?.content?.toString()).toBe("alive");
		const after = await childPids();
		expect(after).toHaveLength(1);
		expect(after).not.toContain(oldPid);
	});

	it("fails the read when the respawned child also dies", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const wrapperDir = await mkdtemp(join(tmpdir(), "blob-reader-wrap-"));
		const flag = join(wrapperDir, "die");
		const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
		const script = join(wrapperDir, "git");
		await writeFile(
			script,
			`#!/bin/sh\n[ -e "$DIE_FLAG" ] && exit 1\nexec ${realGit} "$@"\n`,
		);
		await chmod(script, 0o755);
		const reader = open({
			poolSize: 1,
			env: {
				...ctx.env,
				PATH: `${wrapperDir}:${ctx.env.PATH}`,
				DIE_FLAG: flag,
			},
		});
		try {
			await reader.read(head, "a.txt");
			await writeFile(flag, "");
			for (const pid of await childPids()) process.kill(pid, "SIGKILL");

			await expect(reader.read(head, "a.txt")).rejects.toThrow();
		} finally {
			await rm(wrapperDir, { recursive: true, force: true });
		}
	});

	it("10 parallel reads over a pool of 3 all return correct content", async () => {
		const files: Record<string, string> = {};
		for (let i = 0; i < 10; i++) files[`f${i}.txt`] = `content ${i}`;
		const { head } = await prepare(files);
		const reader = open({ poolSize: 3 });

		const results = await Promise.all(
			Object.keys(files).map((p) => reader.read(head, p)),
		);

		results.forEach((r, i) => {
			expect(r?.content?.toString()).toBe(`content ${i}`);
		});
		expect(await childPids()).toHaveLength(3);
	});

	it("aclose ends all children", async () => {
		const { head } = await prepare({
			"a.txt": "a",
			"b.txt": "b",
			"c.txt": "c",
		});
		const reader = open({ poolSize: 3 });
		await Promise.all(
			["a.txt", "b.txt", "c.txt"].map((p) => reader.read(head, p)),
		);
		expect((await childPids()).length).toBeGreaterThan(0);

		await reader.aclose();

		expect(await childPids()).toEqual([]);
		await expect(reader.read(head, "a.txt")).rejects.toThrow(/closed/);
	});

	it("reads an empty blob", async () => {
		const { head } = await prepare({ "empty.txt": "" });

		const result = await open().read(head, "empty.txt");

		expect(result).toMatchObject({ size: 0, binary: false, truncated: false });
		expect(result?.content?.length).toBe(0);
	});

	it("blob of maxBytes + 1 is truncated", async () => {
		const { head } = await prepare({ "over.txt": "z".repeat(1025) });

		const result = await open({ maxBytes: 1024 }).read(head, "over.txt");

		expect(result).toMatchObject({
			truncated: true,
			content: null,
			size: 1025,
		});
	});

	it("reads a blob spanning many pipe chunks intact", async () => {
		const text = Array.from({ length: 20000 }, (_, i) => `line ${i}\n`).join(
			"",
		);
		const { head } = await prepare({ "long.txt": text });

		const result = await open().read(head, "long.txt");

		expect(text.length).toBeGreaterThan(65536);
		expect(result?.content?.toString("utf8")).toBe(text);
	});

	it("a binary blob does not desync the next read on a single child", async () => {
		const bin = Buffer.alloc(20000, 66);
		bin[3] = 0;
		const { head } = await prepare({ "bin.dat": bin, "ok.txt": "ok" });
		const reader = open({ poolSize: 1 });

		const first = await reader.read(head, "bin.dat");
		const second = await reader.read(head, "ok.txt");

		expect(first).toMatchObject({ binary: true, content: null });
		expect(second?.content?.toString()).toBe("ok");
	});

	it.each([
		["an empty path", false, ""],
		["a rev starting with a dash", true, "a.txt"],
		["a ./ path", false, "./a.txt"],
	])("survives %s and the next read still works", async (_name, dashRev, path) => {
		const { head } = await prepare({ "a.txt": "fine" });
		const reader = open({ poolSize: 1 });

		const odd = await reader.read(dashRev ? "-x" : head, path);

		expect(odd === null || typeof odd.oid === "string").toBe(true);
		expect((await reader.read(head, "a.txt"))?.content?.toString()).toBe(
			"fine",
		);
	});

	it("aclose while a read is queued lets the queued read finish", async () => {
		const { head } = await prepare({
			"a.txt": "a",
			"b.txt": "b",
			"c.txt": "c",
		});
		const reader = open({ poolSize: 1 });

		const reads = ["a.txt", "b.txt", "c.txt"].map((p) => reader.read(head, p));
		const closing = reader.aclose();

		const results = await Promise.all(reads);
		await closing;

		expect(results.map((r) => r?.content?.toString())).toEqual(["a", "b", "c"]);
		expect(await childPids()).toEqual([]);
	});

	it("poolSize 0 is clamped to one child", async () => {
		const { head } = await prepare({ "a.txt": "a" });

		const result = await open({ poolSize: 0 }).read(head, "a.txt");

		expect(result?.content?.toString()).toBe("a");
	});

	it("a second aclose waits for the children to exit", async () => {
		const { head } = await prepare({ "a.txt": "a" });
		const reader = open({ poolSize: 1 });
		await reader.read(head, "a.txt");

		const first = reader.aclose();
		await reader.aclose();
		await first;

		expect(await childPids()).toEqual([]);
	});
});
