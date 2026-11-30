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
	type CacheContext,
	ensureCache,
	fetchPr,
	resolveMergeBase,
} from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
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

describe("ensureCache branch and argv safety", () => {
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
		await expect(stat(marker)).rejects.toThrow();
	});
});

describe("fetchPr", () => {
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

	it("second fetchPr after one new commit transfers only the delta", async () => {
		const base = await origin.commit({ "a.txt": "a" }, "base");
		await ensureCache(ctx);
		await origin.branch("feature", base);
		let head = base;
		for (let i = 0; i < 12; i++) {
			head = await origin.commit({ [`dir/f${i}.txt`]: `v${i}` }, `c${i}`);
		}
		const beforeFirst = await objectCount();
		await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });
		const firstDelta = (await objectCount()) - beforeFirst;

		head = await origin.commit({ "dir/new.txt": "new" }, "one more");
		const beforeSecond = await objectCount();
		await fetchPr(ctx, { number: 5, headSha: head, baseSha: base });
		const secondDelta = (await objectCount()) - beforeSecond;

		expect(firstDelta).toBeGreaterThanOrEqual(12);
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
		const shimDir = join(home, "shim");
		await mkdir(shimDir);
		const shim = join(shimDir, "git");
		const log = join(home, "shim.log");
		await writeFile(
			shim,
			`#!/bin/sh\nfor a in "$@"; do case "$a" in +[0-9a-f]*:refs/rb/pr/*/head) echo blocked >> '${log}'; echo "fatal: not our ref" >&2; exit 128;; esac; done\ncase "$*" in *fetch*) echo passed >> '${log}';; esac\nPATH='${ctx.env.PATH}' exec git "$@"\n`,
		);
		await chmod(shim, 0o755);
		const shimmed = {
			...ctx,
			env: { ...ctx.env, PATH: `${shimDir}:${ctx.env.PATH}` },
		};

		const result = await fetchPr(shimmed, {
			number: 4,
			headSha: head,
			baseSha: base,
		});

		expect((await readFile(log, "utf8")).trim().split("\n")).toEqual([
			"blocked",
			"passed",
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

describe("resolveMergeBase", () => {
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
