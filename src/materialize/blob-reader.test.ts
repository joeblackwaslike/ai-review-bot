import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type BlobReader,
	createGitBlobReader,
	PipeClosedError,
} from "./blob-reader.js";
import { type CacheContext, ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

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
	await Promise.all(
		shimDirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

function open(
	opts: {
		poolSize?: number;
		maxBytes?: number;
		timeoutMs?: number;
		closeGraceMs?: number;
		env?: Record<string, string>;
	} = {},
): BlobReader {
	const reader = createGitBlobReader({
		gitDir,
		env: opts.env ?? ctx.env,
		poolSize: opts.poolSize,
		maxBytes: opts.maxBytes,
		timeoutMs: opts.timeoutMs,
		closeGraceMs: opts.closeGraceMs,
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
	} catch (err) {
		if ((err as { code?: unknown }).code === 1) return [];
		throw err;
	}
}

async function eventually<T>(
	probe: () => Promise<T>,
	done: (value: T) => boolean,
	timeoutMs = 10_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let value = await probe();
	while (!done(value) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 50));
		value = await probe();
	}
	return value;
}

const shimDirs: string[] = [];

async function makeShim(
	body: string,
	extra: Record<string, string> = {},
): Promise<Record<string, string>> {
	const dir = await mkdtemp(join(tmpdir(), "blob-reader-shim-"));
	shimDirs.push(dir);
	const realGit = (await execFileAsync("which", ["git"])).stdout.trim();
	const script = join(dir, "git");
	await writeFile(script, `#!/bin/sh\nREAL=${realGit}\n${body}\n`);
	await chmod(script, 0o755);
	return {
		...ctx.env,
		PATH: `${dir}:${ctx.env.PATH}`,
		SHIM_STATE: join(dir, "state"),
		...extra,
	};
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
		const { head } = await prepare({ "dir/x.txt": "x", "after.txt": "after" });
		const reader = open({ poolSize: 1 });
		const result = await reader.read(head, "dir");

		expect(result).toMatchObject({
			type: "tree",
			content: null,
			truncated: false,
		});
		expect(result?.size).toBeGreaterThan(0);
		expect((await reader.read(head, "after.txt"))?.content?.toString()).toBe(
			"after",
		);
	});

	it("returns commit result for a submodule gitlink", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		const blobOid = (
			await runGit(["hash-object", "-w", "--stdin"], {
				cwd: origin.dir,
				env: origin.env,
				input: Buffer.from("after"),
			})
		).stdout
			.toString("utf8")
			.trim();
		const tree = (
			await runGit(["mktree"], {
				cwd: origin.dir,
				env: origin.env,
				input: Buffer.from(
					`160000 commit ${base}\tsub\n100644 blob ${blobOid}\tr.txt\n`,
				),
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

		const reader = open({ poolSize: 1 });
		const result = await reader.read(head, "sub");

		expect(result).toMatchObject({ type: "commit", oid: base, content: null });
		expect((await reader.read(head, "r.txt"))?.content?.toString()).toBe(
			"after",
		);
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
		const after = await eventually(
			childPids,
			(pids) => pids.length === 1 && !pids.includes(oldPid as number),
		);
		expect(after).toHaveLength(1);
		expect(after).not.toContain(oldPid);
	});

	it("fails the read with PipeClosedError when the respawn dies, then recovers", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const flag = join(tmpdir(), `blob-reader-die-${process.pid}-${Date.now()}`);
		const env = await makeShim(
			'[ -e "$DIE_FLAG" ] && exit 1\nexec "$REAL" "$@"',
			{
				DIE_FLAG: flag,
			},
		);
		const reader = open({ poolSize: 1, env });
		try {
			await reader.read(head, "a.txt");
			await writeFile(flag, "");
			for (const pid of await childPids()) process.kill(pid, "SIGKILL");

			const err = await reader.read(head, "a.txt").catch((e: unknown) => e);
			expect(err).toBeInstanceOf(PipeClosedError);

			await rm(flag, { force: true });
			expect((await reader.read(head, "a.txt"))?.content?.toString()).toBe(
				"alive",
			);
		} finally {
			await rm(flag, { force: true });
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
		["an empty path", ""],
		["a ./ path", "./a.txt"],
		["a path over 4096 bytes", `${"d/".repeat(2049)}x`],
		["a nested .git segment", "sub/.git/x"],
		["a trailing .git segment", "a/.git"],
	])("rejects %s with null and the next read still works", async (_name, path) => {
		const { head } = await prepare({ "a.txt": "fine" });
		const reader = open({ poolSize: 1 });

		expect(await reader.read(head, path)).toBeNull();

		expect((await reader.read(head, "a.txt"))?.content?.toString()).toBe(
			"fine",
		);
	});

	it.each([
		"HEAD",
		"HEAD:..",
		"-x",
		"refs/rb/pr/5/head",
		"stash@{0}",
		":/head",
		"A".repeat(40),
	])("rejects the non-SHA rev %s without spawning a child", async (rev) => {
		await prepare({ "a.txt": "fine" });
		const reader = open();

		await expect(reader.read(rev, "a.txt")).rejects.toThrow(/invalid rev/);
		expect(await childPids()).toEqual([]);
	});

	it("rejects a rev containing a NUL", async () => {
		const { head } = await prepare({ "a.txt": "fine" });

		await expect(open().read(`${head}\0`, "a.txt")).rejects.toThrow(
			/invalid rev/,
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

	it.each([
		["poolSize 0", { poolSize: 0 }],
		["poolSize NaN", { poolSize: Number.NaN }],
		["poolSize Infinity", { poolSize: Number.POSITIVE_INFINITY }],
		["poolSize 1.9", { poolSize: 1.9 }],
		["timeoutMs NaN", { timeoutMs: Number.NaN }],
		["closeGraceMs NaN", { closeGraceMs: Number.NaN }],
		["maxBytes NaN", { maxBytes: Number.NaN }],
		["timeoutMs MAX_SAFE_INTEGER", { timeoutMs: Number.MAX_SAFE_INTEGER }],
		[
			"closeGraceMs MAX_SAFE_INTEGER",
			{ closeGraceMs: Number.MAX_SAFE_INTEGER },
		],
	])("%s still reads and closes", async (_n, opts) => {
		const { head } = await prepare({ "a.txt": "a" });
		const reader = open(opts);

		const result = await reader.read(head, "a.txt");
		await reader.aclose();

		expect(result?.content?.toString()).toBe("a");
	});

	it("aclose resolves only after the child has fully exited", async () => {
		const { head } = await prepare({ "a.txt": "a" });
		const marker = join(
			tmpdir(),
			`blob-reader-marker-${process.pid}-${Date.now()}`,
		);
		const env = await makeShim(
			'"$REAL" "$@"\nsleep 0.3\necho done > "$MARKER"',
			{ MARKER: marker },
		);
		const reader = open({ poolSize: 1, env });
		await reader.read(head, "a.txt");

		await reader.aclose();

		try {
			expect(await readFile(marker, "utf8")).toBe("done\n");
		} finally {
			await rm(marker, { force: true });
		}
	});

	it("a second aclose also waits for the children to exit", async () => {
		const { head } = await prepare({ "a.txt": "a" });
		const marker = join(
			tmpdir(),
			`blob-reader-marker2-${process.pid}-${Date.now()}`,
		);
		const env = await makeShim(
			'"$REAL" "$@"\nsleep 0.3\necho done > "$MARKER"',
			{ MARKER: marker },
		);
		const reader = open({ poolSize: 1, env });
		await reader.read(head, "a.txt");

		void reader.aclose();
		await reader.aclose();

		try {
			expect(await readFile(marker, "utf8")).toBe("done\n");
			expect(await childPids()).toEqual([]);
		} finally {
			await rm(marker, { force: true });
		}
	});

	it.each([
		["a NUL in the path", "a\0b"],
		["a bare dot", "."],
		["a bare parent", ".."],
		["a trailing parent segment", "a/.."],
	])("rejects %s without desyncing the next read", async (_n, path) => {
		const { head } = await prepare({ "a.txt": "fine" });
		const reader = open({ poolSize: 1 });

		expect(await reader.read(head, path)).toBeNull();

		expect((await reader.read(head, "a.txt"))?.content?.toString()).toBe(
			"fine",
		);
	});

	it("flags binary for a NUL at index 8191 but not at 8192", async () => {
		const inside = Buffer.alloc(9000, 65);
		inside[8191] = 0;
		const outside = Buffer.alloc(9000, 65);
		outside[8192] = 0;
		const { head } = await prepare({ "in.dat": inside, "out.dat": outside });
		const reader = open({ poolSize: 1 });

		expect(await reader.read(head, "in.dat")).toMatchObject({
			binary: true,
			content: null,
		});
		expect(await reader.read(head, "out.dat")).toMatchObject({
			binary: false,
			content: outside,
		});
	});

	it.each([
		[
			"pointer text not at the start",
			"x\nversion https://git-lfs.github.com/spec/v1\n",
		],
		[
			"a near-miss prefix",
			"version https://git-lfs.github.com/specs/v1\noid sha256:aa\n",
		],
	])("does not flag an LFS pointer for %s", async (_n, text) => {
		const { head } = await prepare({ "f.txt": text });

		const result = await open().read(head, "f.txt");

		expect(result).toMatchObject({ lfsPointer: false, binary: false });
		expect(result?.content?.toString()).toBe(text);
	});

	it("an LFS pointer over the cap is reported as truncated, not as a pointer", async () => {
		const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${"a".repeat(64)}\nsize 5\n`;
		const { head } = await prepare({ "p.bin": pointer });

		const result = await open({ maxBytes: 50 }).read(head, "p.bin");

		expect(result).toMatchObject({
			truncated: true,
			lfsPointer: false,
			content: null,
		});
	});

	it("returns null for an ambiguous response and stays in sync", async () => {
		const { head } = await prepare({ "a.txt": "alive", "b.txt": "next" });
		const requestBytes = `${head}:a.txt\0`.length;
		const env = await makeShim(
			`if [ ! -e "$SHIM_STATE" ]; then : > "$SHIM_STATE"; dd bs=1 count=${requestBytes} of=/dev/null 2>/dev/null; printf "x:y ambiguous\\0"; fi\nexec "$REAL" "$@"`,
		);
		const reader = open({ poolSize: 1, closeGraceMs: 200, env });

		expect(await reader.read(head, "a.txt")).toBeNull();

		expect((await reader.read(head, "b.txt"))?.content?.toString()).toBe(
			"next",
		);
	});

	it("drains an oversize multi-chunk blob and the next read is correct", async () => {
		const big = Buffer.alloc(300 * 1024);
		for (let i = 0; i < big.length; i++) big[i] = 97 + (i % 26);
		const { head } = await prepare({ "big.txt": big, "next.txt": "next" });
		const reader = open({ poolSize: 1, maxBytes: 1024 });

		const first = await reader.read(head, "big.txt");
		const second = await reader.read(head, "next.txt");

		expect(first).toMatchObject({ truncated: true, size: big.length });
		expect(second?.content?.toString()).toBe("next");
	});

	it("a silent child times out without a retry and its whole process group dies", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const env = await makeShim(
			'echo x >> "$SHIM_STATE.count"\nsh -c \'sleep 300; :\' sh "$@" &\nwait',
		);
		const reader = open({
			poolSize: 1,
			timeoutMs: 3000,
			closeGraceMs: 200,
			env,
		});

		const err = await reader.read(head, "a.txt").catch((e: unknown) => e);

		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(PipeClosedError);
		expect((err as Error).message).toMatch(/timed out after 3000ms/);
		const counted = await eventually(
			() => readFile(`${env.SHIM_STATE}.count`, "utf8").catch(() => ""),
			(text) => text !== "",
		);
		expect(counted.trim().split("\n")).toHaveLength(1);
		expect(await eventually(childPids, (pids) => pids.length === 0)).toEqual(
			[],
		);
	});

	it("a normal read succeeds on the same reader after a timeout", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const env = await makeShim(
			'if [ ! -e "$SHIM_STATE" ]; then : > "$SHIM_STATE"; cat >/dev/null; exit 0; fi\nexec "$REAL" "$@"',
		);
		const reader = open({
			poolSize: 1,
			timeoutMs: 3000,
			closeGraceMs: 200,
			env,
		});

		await expect(reader.read(head, "a.txt")).rejects.toThrow(/timed out/);

		expect((await reader.read(head, "a.txt"))?.content?.toString()).toBe(
			"alive",
		);
	});

	it("aclose kills a child that ignores stdin EOF after the grace period", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const env = await makeShim('"$REAL" "$@"\ntrap \'\' TERM\nsleep 60');
		const reader = open({ poolSize: 1, closeGraceMs: 200, env });
		await reader.read(head, "a.txt");

		await reader.aclose();

		expect(await eventually(childPids, (pids) => pids.length === 0)).toEqual(
			[],
		);
	});

	it("carries exit code and stderr tail, and attaches the first failure as cause", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const env = await makeShim('echo "boom: bad thing" >&2\nexit 3');
		const reader = open({ poolSize: 1, env });

		const err = await reader.read(head, "a.txt").catch((e: unknown) => e);

		expect(err).toBeInstanceOf(PipeClosedError);
		expect(err).toMatchObject({
			exitCode: 3,
			stderrTail: expect.stringContaining("boom: bad thing"),
		});
		expect((err as Error).message).toMatch(/exit 3.*boom: bad thing/s);
		expect((err as Error).cause).toBeInstanceOf(PipeClosedError);
		expect((err as Error).cause).toMatchObject({ exitCode: 3 });
	});

	it("rejects with an unexpected-header error on a garbled response", async () => {
		const { head } = await prepare({ "a.txt": "alive" });
		const env = await makeShim("printf 'garbage\\0'\ncat >/dev/null");
		const reader = open({ poolSize: 1, closeGraceMs: 200, env });

		await expect(reader.read(head, "a.txt")).rejects.toThrow(
			/unexpected cat-file header/,
		);
	});
});
