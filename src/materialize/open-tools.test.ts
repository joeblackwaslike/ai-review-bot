import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CacheContext } from "./cache.js";
import { buildEnv } from "./env.js";
import { openToolsForPr } from "./open-tools.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { leaseWorktree } from "./worktree.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let origin: Origin;
let home: string;
let ctx: CacheContext;
let baseSha: string;
let headSha: string;

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "open-tools-root-"));
	const layout = layoutFor(join(home, "root"));
	ctx = {
		layout,
		env: buildEnv({
			home,
			root: layout.root,
			extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		}),
		repoId: 9,
		url: origin.url,
		defaultBranch: "main",
	};
	baseSha = await origin.commit({ "a.txt": "base\n" }, "base");
	await origin.branch("pr-1", baseSha);
	headSha = await origin.commit({ "a.txt": "head\n", "b.txt": "new\n" }, "pr");
	await origin.branch("main", baseSha);
});

afterEach(async () => {
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

const pr = (overrides: Partial<Parameters<typeof openToolsForPr>[1]> = {}) => ({
	number: 1,
	headSha,
	baseSha,
	trusted: true,
	...overrides,
});

describe("openToolsForPr", () => {
	it("checks out the PR head and serves both sides through the tools", async () => {
		const session = await openToolsForPr(ctx, pr(), []);
		expect(session).not.toBeNull();
		const root = session?.env.ws.headRoot ?? "";
		expect(await readFile(join(root, "a.txt"), "utf8")).toBe("head\n");
		const base = await session?.env.blobs.read("base", "a.txt");
		expect(base).toMatchObject({ kind: "text", text: "base\n" });
		await session?.dispose();
	});

	it("releases the worktree lease on dispose so the next review can reuse it", async () => {
		const session = await openToolsForPr(ctx, pr(), []);
		const held = await leaseWorktree(ctx, { number: 2, mergeBase: baseSha }, 1);
		expect(held).toBeNull();
		await session?.dispose();
		const after = await leaseWorktree(
			ctx,
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(after).not.toBeNull();
		await after?.release();
	});

	it("opens nothing for an untrusted PR", async () => {
		expect(await openToolsForPr(ctx, pr({ trusted: false }), [])).toBeNull();
	});

	it("opens nothing when the head SHA is gone from the remote", async () => {
		const gone = await openToolsForPr(ctx, pr({ headSha: "f".repeat(40) }), []);
		expect(gone).toBeNull();
	});
});
