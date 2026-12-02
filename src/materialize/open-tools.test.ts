import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as checkoutEnv from "../reviewer-tools/checkout-env.js";
import type { CacheContext } from "./cache.js";
import { buildEnv } from "./env.js";
import { openToolsForPr } from "./open-tools.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { leaseWorktree, updateWorktree } from "./worktree.js";

vi.mock("./worktree.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./worktree.js")>();
	return { ...actual, updateWorktree: vi.fn(actual.updateWorktree) };
});
vi.mock("../reviewer-tools/checkout-env.js", async (importOriginal) => {
	const actual =
		await importOriginal<typeof import("../reviewer-tools/checkout-env.js")>();
	return { ...actual, toolEnvForCheckout: vi.fn(actual.toolEnvForCheckout) };
});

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

	it("reads the merge base as the base side when the base branch has moved on", async () => {
		await origin.branch("main", baseSha);
		const tipSha = await origin.commit({ "a.txt": "tip\n" }, "main moved");
		const session = await openToolsForPr(ctx, pr({ baseSha: tipSha }), []);
		const base = await session?.env.blobs.read("base", "a.txt");
		expect(base).toMatchObject({ kind: "text", text: "base\n" });
		await session?.dispose();
	});

	it("opens nothing when every pooled worktree is leased", async () => {
		const first = await openToolsForPr(ctx, pr(), []);
		const second = await openToolsForPr(ctx, pr({ number: 2 }), []);
		const third = await openToolsForPr(ctx, pr({ number: 3 }), []);
		expect(first).not.toBeNull();
		expect(second).not.toBeNull();
		expect(third).toBeNull();
		await first?.dispose();
		await second?.dispose();
	});

	it("opens nothing and frees the lease when the worktree checkout is broken", async () => {
		vi.mocked(updateWorktree).mockResolvedValueOnce({
			status: "worktree_broken",
			error: new Error("checkout failed") as never,
		});
		expect(await openToolsForPr(ctx, pr(), [])).toBeNull();
		const after = await leaseWorktree(
			ctx,
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(after).not.toBeNull();
		await after?.release();
	});

	it("frees the lease and rethrows when updating the worktree throws", async () => {
		vi.mocked(updateWorktree).mockRejectedValueOnce(new Error("disk full"));
		await expect(openToolsForPr(ctx, pr(), [])).rejects.toThrow("disk full");
		const after = await leaseWorktree(
			ctx,
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(after).not.toBeNull();
		await after?.release();
	});

	it("frees the lease and rethrows when building the tools throws", async () => {
		vi.mocked(checkoutEnv.toolEnvForCheckout).mockImplementationOnce(() => {
			throw new Error("tools failed");
		});
		await expect(openToolsForPr(ctx, pr(), [])).rejects.toThrow("tools failed");
		const after = await leaseWorktree(
			ctx,
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(after).not.toBeNull();
		await after?.release();
	});

	it("releases the lease even when disposing the tools throws", async () => {
		vi.mocked(checkoutEnv.toolEnvForCheckout).mockImplementationOnce(
			(checkout, files, signal) => ({
				...checkoutEnv.toolEnvForCheckout(checkout, files, signal),
				dispose: async () => {
					throw new Error("rm failed");
				},
			}),
		);
		const session = await openToolsForPr(ctx, pr(), []);
		await expect(session?.dispose()).rejects.toThrow("rm failed");
		const after = await leaseWorktree(
			ctx,
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(after).not.toBeNull();
		await after?.release();
	});

	it("logs why no tools were opened", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		await openToolsForPr(ctx, pr({ trusted: false }), []);
		expect(log).toHaveBeenCalledWith("reviewer tools not opened", {
			pr: 1,
			reason: "author is not trusted",
		});
		log.mockRestore();
	});

	it("stops before leasing a worktree once the caller aborted", async () => {
		const abandoned = new AbortController();
		abandoned.abort();
		expect(await openToolsForPr(ctx, pr(), [], abandoned.signal)).toBeNull();
		const lease = await leaseWorktree(
			ctx,
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(lease).not.toBeNull();
		await lease?.release();
	});

	it("hands the tools the bot's git env with replace objects off, and the scratch dir", async () => {
		const session = await openToolsForPr(ctx, pr(), []);
		expect(vi.mocked(checkoutEnv.toolEnvForCheckout)).toHaveBeenCalledWith(
			expect.objectContaining({
				scratchDir: ctx.layout.tmpDir,
				gitEnv: expect.objectContaining({
					GIT_CONFIG_GLOBAL: ctx.env.GIT_CONFIG_GLOBAL,
					GIT_NO_REPLACE_OBJECTS: "1",
				}),
			}),
			[],
		);
		await session?.dispose();
	});
});
