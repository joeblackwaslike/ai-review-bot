import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	assertSha,
	type CacheContext,
	ensureCache,
	fetchPr,
	resolveMergeBase,
} from "./cache.js";
import { buildEnv } from "./env.js";
import { GitError, runGit } from "./git.js";
import { tryLock } from "./lock.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";

let origin: Origin;
let home: string;
let ctx: CacheContext;

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "materialize-root-"));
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

const cacheGit = (args: string[]) =>
	runGit(args, { gitDir: ctx.layout.cacheDir(ctx.repoId), env: ctx.env });

const cacheText = async (args: string[]) =>
	(await cacheGit(args)).stdout.toString("utf8").trim();

async function logShim(
	extra = "",
): Promise<{ shimmed: CacheContext; log: string }> {
	const shimDir = join(home, "shim");
	await mkdir(shimDir, { recursive: true });
	const log = join(home, "shim.log");
	await writeFile(
		join(shimDir, "git"),
		`#!/bin/sh\nif [ "$1" = --git-dir ]; then sub="$3"; elif [ "$1" = -c ]; then sub="$3"; else sub="$1"; fi\necho "$sub" >> '${log}'\n${extra}\nPATH='${ctx.env.PATH}' exec git "$@"\n`,
	);
	await chmod(join(shimDir, "git"), 0o755);
	return {
		shimmed: {
			...ctx,
			env: { ...ctx.env, PATH: `${shimDir}:${ctx.env.PATH}` },
		},
		log,
	};
}

async function subcommands(log: string): Promise<string[]> {
	return (await readFile(log, "utf8")).trim().split("\n").filter(Boolean);
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function expectBlockedUntilReleased<T>(
	start: () => Promise<T>,
): Promise<T> {
	const held = await tryLock(ctx.layout.lockDir, `${ctx.repoId}.git`);
	expect(held).not.toBeNull();
	let done = false;
	const running = start().finally(() => {
		done = true;
	});
	await sleep(400);
	expect(done).toBe(false);
	await held?.release();
	return running;
}

async function objectCount(): Promise<number> {
	const out = await cacheText(["count-objects", "-v"]);
	const field = (name: string) =>
		Number(new RegExp(`^${name}: (\\d+)$`, "m").exec(out)?.[1]);
	return field("count") + field("in-pack");
}

describe("ensureCache", () => {
	it("creates a blobless bare repo with the §6 config", async () => {
		const c0 = await origin.commit({ "a.txt": "a" }, "c0");
		await ensureCache(ctx);

		expect(await cacheText(["rev-parse", "--is-bare-repository"])).toBe("true");
		const cfg = async (key: string) => cacheText(["config", "--get", key]);
		expect(await cfg("remote.origin.fetch")).toBe(
			"+refs/heads/main:refs/heads/main",
		);
		expect(await cfg("remote.origin.partialclonefilter")).toBe("blob:none");
		expect(await cfg("gc.auto")).toBe("0");
		expect(await cfg("maintenance.auto")).toBe("false");
		expect(await cfg("fetch.writeCommitGraph")).toBe("true");
		expect(await cfg("core.symlinks")).toBe("false");
		expect(await cfg("core.hooksPath")).toBe("/dev/null");
		expect(await cfg("transfer.fsckObjects")).toBe("true");
		expect(await cfg("fetch.fsckObjects")).toBe("true");
		expect(await cacheText(["rev-parse", "refs/heads/main"])).toBe(c0);
	});

	it("is idempotent and leaves no .partial dir", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		await ensureCache(ctx);
		const before = await stat(ctx.layout.cacheDir(ctx.repoId));
		await ensureCache(ctx);
		const after = await stat(ctx.layout.cacheDir(ctx.repoId));
		expect(after.ino).toBe(before.ino);
		expect(await readdir(ctx.layout.tmpDir)).toEqual([]);
	});

	it("replaces a leftover .partial dir from a crashed attempt", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		const partial = join(ctx.layout.tmpDir, "7.git.partial");
		await mkdir(partial, { recursive: true });
		await writeFile(join(partial, "junk"), "half-cloned");
		await ensureCache(ctx);
		expect(await cacheText(["rev-parse", "--is-bare-repository"])).toBe("true");
		expect(await readdir(ctx.layout.tmpDir)).toEqual([]);
	});
});

describe("ensureCache boundary and failure handling", () => {
	it.each([
		["zero", 0],
		["negative", -1],
		["fractional", 1.5],
		["NaN", Number.NaN],
	])("rejects a %s repoId", async (_label, repoId) => {
		await expect(ensureCache({ ...ctx, repoId })).rejects.toThrow(
			/invalid repoId/,
		);
	});

	it.each([
		"-x",
		"/x",
		"a..b",
		"a b",
		"",
		"a;b",
	])("rejects the defaultBranch %j", async (defaultBranch) => {
		await expect(ensureCache({ ...ctx, defaultBranch })).rejects.toThrow(
			/invalid defaultBranch/,
		);
	});

	it.each([
		"https://tok@example.invalid/x.git",
		"https://user:hunter2@example.invalid/x.git",
		"ssh://user:hunter2@example.invalid/x.git",
	])("rejects the credential url %s without echoing it", async (url) => {
		const err = await ensureCache({ ...ctx, url }).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(GitError);
		expect((err as Error).message).toMatch(/credentials/);
		expect((err as Error).message).not.toMatch(/hunter2|tok/);
	});

	it("accepts an ssh url whose username is the transport user", async () => {
		const err = await ensureCache({
			...ctx,
			url: "ssh://git@127.0.0.1:1/org/repo.git",
		}).catch((e: unknown) => e);
		expect(err).toBeInstanceOf(GitError);
	});

	it("re-clones a cache dir that has no HEAD", async () => {
		const c0 = await origin.commit({ "a.txt": "a" }, "c0");
		const dir = ctx.layout.cacheDir(ctx.repoId);
		await mkdir(dir, { recursive: true });
		await writeFile(join(dir, "junk"), "x");
		await ensureCache(ctx);
		expect(await cacheText(["rev-parse", "refs/heads/main"])).toBe(c0);
	});

	it("removes the .partial dir when a post-clone step fails", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		const shimDir = join(home, "shim");
		await mkdir(shimDir);
		const shim = join(shimDir, "git");
		await writeFile(
			shim,
			`#!/bin/sh\nfor a in "$@"; do [ "$a" = config ] && { echo "fatal: no config" >&2; exit 1; }; done\nPATH='${ctx.env.PATH}' exec git "$@"\n`,
		);
		await chmod(shim, 0o755);
		const shimmed = {
			...ctx,
			env: { ...ctx.env, PATH: `${shimDir}:${ctx.env.PATH}` },
		};
		await expect(ensureCache(shimmed)).rejects.toThrow(/no config/);
		expect(await readdir(ctx.layout.tmpDir)).toEqual([]);
	});
});

describe("ensureCache locking", { timeout: 30_000 }, () => {
	it("waits for a held repo lock before cloning", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		await expectBlockedUntilReleased(() => ensureCache(ctx));
		expect(await cacheText(["rev-parse", "--is-bare-repository"])).toBe("true");
	});

	it("clones exactly once for two concurrent calls", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		const { shimmed, log } = await logShim();
		await Promise.all([ensureCache(shimmed), ensureCache(shimmed)]);
		expect((await subcommands(log)).filter((c) => c === "clone")).toHaveLength(
			1,
		);
		expect(await readdir(ctx.layout.tmpDir)).toEqual([]);
	});
});

describe("ensureCache branch and argv safety", () => {
	it("applies fsck checks to the clone itself", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		const { shimmed, log } = await logShim(
			`[ "$sub" = clone ] && echo "$*" > '${join(home, "clone.argv")}'`,
		);
		await ensureCache(shimmed);
		expect(await readFile(join(home, "clone.argv"), "utf8")).toContain(
			"-c transfer.fsckObjects=true",
		);
		expect((await subcommands(log)).includes("clone")).toBe(true);
	});

	it("clones the default branch even when origin HEAD is another branch", async () => {
		const c0 = await origin.commit({ "a.txt": "a" }, "c0");
		await origin.branch("feature", c0);
		await origin.commit({ "b.txt": "b" }, "on feature");
		await ensureCache(ctx);
		expect(await cacheText(["rev-parse", "refs/heads/main"])).toBe(c0);
	});

	it("treats a dash-leading url as a path, not a git option", async () => {
		const marker = join(home, "injected");
		const evil = { ...ctx, url: `--upload-pack=touch ${marker}` };
		await expect(ensureCache(evil)).rejects.toThrow(
			/repository '--upload-pack=touch .*' does not exist/,
		);
	});
});

describe("fetchPr", { timeout: 30_000 }, () => {
	it("stores refs/rb/pr/N/head and base", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		await origin.branch("feature", base);
		const head = await origin.commit({ "b.txt": "b" }, "head");

		const result = await fetchPr(ctx, {
			number: 5,
			headSha: head,
			baseSha: base,
		});

		expect(result).toEqual({ status: "ok" });
		expect(await cacheText(["rev-parse", "refs/rb/pr/5/head"])).toBe(head);
		expect(await cacheText(["rev-parse", "refs/rb/pr/5/base"])).toBe(base);
	});

	it("waits for a held repo lock before fetching", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		await origin.branch("feature", base);
		const head = await origin.commit({ "b.txt": "b" }, "head");

		const result = await expectBlockedUntilReleased(() =>
			fetchPr(ctx, { number: 8, headSha: head, baseSha: base }),
		);

		expect(result).toEqual({ status: "ok" });
		expect(await cacheText(["rev-parse", "refs/rb/pr/8/head"])).toBe(head);
	});

	it("keeps the PR blobs out of the blobless cache", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		await origin.branch("feature", base);
		const head = await origin.commit({ "b.txt": "new blob" }, "head");
		const blob = (
			await runGit(["rev-parse", `${head}:b.txt`], {
				cwd: origin.dir,
				env: origin.env,
			})
		).stdout
			.toString("utf8")
			.trim();

		await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });

		const listing = await cacheText([
			"rev-list",
			"--objects",
			"--missing=print",
			"refs/rb/pr/5/head",
		]);
		expect(listing).toContain(`?${blob}`);
	});

	it("second fetchPr after one new commit transfers only the delta", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		await origin.branch("feature", base);
		const many = Object.fromEntries(
			Array.from({ length: 12 }, (_, i) => [`dir/f${i}.txt`, `v${i}`]),
		);
		let head = await origin.commit(many, "twelve files");
		const beforeFirst = await objectCount();
		await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });
		const firstDelta = (await objectCount()) - beforeFirst;

		head = await origin.commit({ "dir/new.txt": "new" }, "one more");
		const beforeSecond = await objectCount();
		await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });
		const secondDelta = (await objectCount()) - beforeSecond;

		expect(firstDelta).toBeGreaterThanOrEqual(3);
		expect(secondDelta).toBeGreaterThan(0);
		expect(secondDelta).toBeLessThanOrEqual(5);
		expect(await cacheText(["rev-parse", "refs/rb/pr/5/head"])).toBe(head);
	});

	it("returns stale when the head sha is gone and the pull ref differs", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		const other = await origin.commit({ "b.txt": "b" }, "other");
		await origin.setRef("refs/pull/9/head", other);
		await ensureCache(ctx);

		const result = await fetchPr(ctx, {
			number: 9,
			headSha: "1".repeat(40),
			baseSha: base,
		});

		expect(result).toEqual({ status: "stale" });
		await expect(
			cacheGit(["rev-parse", "--verify", "refs/rb/pr/9/head"]),
		).rejects.toThrow();
		await expect(
			cacheGit(["rev-parse", "--verify", "refs/rb/pr/9/base"]),
		).rejects.toThrow();
	});

	it("rejects with a GitError, not stale, when the base sha is unknown but the pull ref exists", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await origin.branch("feature", base);
		const head = await origin.commit({ "b.txt": "b" }, "head");
		await origin.setRef("refs/pull/6/head", head);
		await ensureCache(ctx);

		await expect(
			fetchPr(ctx, { number: 6, headSha: head, baseSha: "3".repeat(40) }),
		).rejects.toBeInstanceOf(GitError);
	});

	it("does not try the pull ref after a transport failure", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		const hex40 = "[0-9a-f]".repeat(40);
		const { shimmed, log } = await logShim(
			`for a in "$@"; do case "$a" in +${hex40}:refs/rb/pr/*/head) echo "fatal: unable to access: Could not resolve host" >&2; exit 128;; esac; done`,
		);

		await expect(
			fetchPr(shimmed, { number: 3, headSha: "4".repeat(40), baseSha: base }),
		).rejects.toThrow(/Could not resolve host/);

		expect((await subcommands(log)).filter((c) => c === "fetch")).toHaveLength(
			1,
		);
	});

	it("rejects, not stale, when the fallback cannot find the base ref", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		const hex40 = "[0-9a-f]".repeat(40);
		const { shimmed } = await logShim(
			`for a in "$@"; do case "$a" in +${hex40}:refs/rb/pr/*/head) echo "fatal: not our ref" >&2; exit 128;; +refs/pull/*) echo "fatal: couldn't find remote ref ${base}" >&2; exit 128;; esac; done`,
		);

		const err = await fetchPr(shimmed, {
			number: 3,
			headSha: "4".repeat(40),
			baseSha: base,
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(GitError);
		expect((err as GitError).message).toContain("(first attempt: ");
	});

	it("does not swallow a non-git failure from the first attempt", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		const broken = { ...ctx, env: { ...ctx.env, BAD: "a\0b" } };

		const err = await fetchPr(broken, {
			number: 3,
			headSha: "4".repeat(40),
			baseSha: base,
		}).catch((e: unknown) => e);

		expect(err).toBeInstanceOf(Error);
		expect(err).not.toBeInstanceOf(GitError);
	});

	it.each([
		["zero", 0],
		["negative", -2],
		["fractional", 2.5],
	])("rejects a %s PR number", async (_label, number) => {
		await expect(
			fetchPr(ctx, {
				number,
				headSha: "a".repeat(40),
				baseSha: "b".repeat(40),
			}),
		).rejects.toThrow(/invalid PR number/);
	});

	it("returns stale and removes the head ref when the pull ref is missing", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);

		const result = await fetchPr(ctx, {
			number: 11,
			headSha: "2".repeat(40),
			baseSha: base,
		});

		expect(result).toEqual({ status: "stale" });
		await expect(
			cacheGit(["rev-parse", "--verify", "refs/rb/pr/11/head"]),
		).rejects.toThrow();
	});

	it("falls back to the pull ref when the sha fetch fails and it matches", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await origin.branch("feature", base);
		const head = await origin.commit({ "b.txt": "b" }, "head");
		await origin.setRef("refs/pull/4/head", head);
		await ensureCache(ctx);
		const hex40 = "[0-9a-f]".repeat(40);
		const { shimmed, log } = await logShim(
			`for a in "$@"; do case "$a" in +${hex40}:refs/rb/pr/*/head) echo "fatal: not our ref" >&2; exit 128;; esac; done`,
		);

		const result = await fetchPr(shimmed, {
			number: 4,
			headSha: head,
			baseSha: base,
		});

		expect((await subcommands(log)).filter((c) => c === "fetch")).toEqual([
			"fetch",
			"fetch",
		]);
		expect(result).toEqual({ status: "ok" });
		expect(await cacheText(["rev-parse", "refs/rb/pr/4/head"])).toBe(head);
	});

	it("rejects shas that are not 40-64 lowercase hex chars", async () => {
		const good = "a".repeat(40);
		await expect(
			fetchPr(ctx, { number: 1, headSha: "--upload-pack=x", baseSha: good }),
		).rejects.toThrow(/invalid headSha/);
		await expect(
			fetchPr(ctx, { number: 1, headSha: good, baseSha: "-abc" }),
		).rejects.toThrow(/invalid baseSha/);
		await expect(resolveMergeBase(ctx, "--all", good)).rejects.toThrow(
			/invalid baseSha/,
		);
		await expect(resolveMergeBase(ctx, good, "main")).rejects.toThrow(
			/invalid headSha/,
		);
	});

	it("throws when git merge-base exits 0 with no output", async () => {
		await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		const { shimmed } = await logShim(
			'for a in "$@"; do [ "$a" = merge-base ] && exit 0; done',
		);

		await expect(
			resolveMergeBase(shimmed, "a".repeat(40), "b".repeat(40)),
		).rejects.toThrow(/empty output/);
	});

	it("two concurrent fetchPr calls both succeed", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		await origin.branch("feature", base);
		const head = await origin.commit({ "b.txt": "b" }, "head");

		const results = await Promise.all([
			fetchPr(ctx, { number: 1, headSha: head, baseSha: base }),
			fetchPr(ctx, { number: 2, headSha: head, baseSha: base }),
		]);

		expect(results).toEqual([{ status: "ok" }, { status: "ok" }]);
		expect(await cacheText(["rev-parse", "refs/rb/pr/1/head"])).toBe(head);
		expect(await cacheText(["rev-parse", "refs/rb/pr/2/head"])).toBe(head);
	});
});

describe("assertSha", () => {
	it.each([
		["40 lowercase hex", "a".repeat(40)],
		["64 lowercase hex", "0".repeat(64)],
	])("accepts %s", (_label, value) => {
		expect(() => assertSha("sha", value)).not.toThrow();
	});

	it.each([
		["39 chars", "a".repeat(39)],
		["41 chars", "a".repeat(41)],
		["65 chars", "a".repeat(65)],
		["uppercase", "A".repeat(40)],
		["trailing newline", `${"a".repeat(40)}\n`],
		["option prefix", `--x${"a".repeat(40)}`],
		["trailing option", `${"a".repeat(40)} --all`],
	])("rejects %s", (_label, value) => {
		expect(() => assertSha("sha", value)).toThrow(/invalid sha/);
	});
});

describe("resolveMergeBase", { timeout: 30_000 }, () => {
	it("rejects with a GitError when an object is missing", async () => {
		await origin.commit({ "a.txt": "a" }, "c0");
		await ensureCache(ctx);
		await expect(
			resolveMergeBase(ctx, "5".repeat(40), "6".repeat(40)),
		).rejects.toBeInstanceOf(GitError);
	});

	it("returns the fork point and null for unrelated histories", async () => {
		const fork = await origin.commit({ "a.txt": "a" }, "fork");
		const baseTip = await origin.commit({ "m.txt": "m" }, "main moves");
		await ensureCache(ctx);
		await origin.branch("feature", fork);
		const head = await origin.commit({ "f.txt": "f" }, "feature");
		await origin.branch("island", null);
		const unrelated = await origin.commit({ "z.txt": "z" }, "island");
		await fetchPr(ctx, { number: 1, headSha: head, baseSha: baseTip });
		await fetchPr(ctx, { number: 2, headSha: unrelated, baseSha: baseTip });

		expect(await resolveMergeBase(ctx, baseTip, head)).toBe(fork);
		expect(await resolveMergeBase(ctx, baseTip, unrelated)).toBeNull();
	});
});
