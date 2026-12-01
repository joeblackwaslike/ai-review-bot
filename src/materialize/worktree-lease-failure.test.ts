import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { type CacheContext, ensureCache } from "./cache.js";
import { buildEnv } from "./env.js";
import { tryLock } from "./lock.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { leaseWorktree } from "./worktree.js";

const hook = vi.hoisted(() => ({ readyStats: 0, failOn: 0 }));

vi.mock("node:fs/promises", async (importOriginal) => {
	const actual = await importOriginal<typeof import("node:fs/promises")>();
	return {
		...actual,
		stat: async (...args: Parameters<typeof actual.stat>) => {
			if (String(args[0]).endsWith(".ready")) {
				hook.readyStats++;
				if (hook.readyStats === hook.failOn) {
					throw Object.assign(new Error("stat boom"), { code: "EIO" });
				}
			}
			return actual.stat(...args);
		},
	};
});

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let origin: Origin;
let home: string;
let ctx: CacheContext;
let sha: string;

beforeEach(async () => {
	hook.readyStats = 0;
	hook.failOn = 0;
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
	sha = await origin.commit({ "a.txt": "a\n" }, "base");
	await ensureCache(ctx);
});

afterEach(async () => {
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

it("releases the worktree lock when the .ready re-check fails", async () => {
	const pr = { number: 1, mergeBase: sha };
	const first = await leaseWorktree(ctx, pr, 1);
	await first?.release();
	hook.readyStats = 0;
	hook.failOn = 2;
	await expect(leaseWorktree(ctx, pr, 1)).rejects.toThrow("stat boom");
	const guard = await tryLock(ctx.layout.lockDir, `${ctx.repoId}.wt-1`);
	expect(guard).not.toBeNull();
	await guard?.release();
});
