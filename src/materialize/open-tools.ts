import type { PullFile } from "../review.js";
import {
	type ToolSession,
	toolEnvForCheckout,
} from "../reviewer-tools/checkout-env.js";
import {
	type CacheContext,
	ensureCache,
	fetchPr,
	resolveMergeBase,
} from "./cache.js";
import { leaseWorktree, updateWorktree } from "./worktree.js";

const MAX_WORKTREES = 2;

/** The PR under review. Only a `trusted` PR is checked out. */
export interface ToolPr {
	number: number;
	headSha: string;
	baseSha: string;
	trusted: boolean;
}

/**
 * Checks out a PR into the worktree pool and opens reviewer tools over it. Returns null
 * when the PR should be reviewed from the diff alone: untrusted author, a head SHA the
 * remote no longer has, no merge base, a full pool, or a checkout that did not complete.
 * `dispose` removes the base-side worktree and releases the lease.
 */
export async function openToolsForPr(
	ctx: CacheContext,
	pr: ToolPr,
	files: PullFile[],
): Promise<ToolSession | null> {
	if (!pr.trusted) return null;
	await ensureCache(ctx);
	const fetched = await fetchPr(ctx, pr);
	if (fetched.status === "stale") return null;
	const mergeBase = await resolveMergeBase(ctx, pr.baseSha, pr.headSha);
	if (mergeBase === null) return null;
	const wt = await leaseWorktree(
		ctx,
		{ number: pr.number, mergeBase },
		MAX_WORKTREES,
	);
	if (wt === null) return null;
	try {
		const updated = await updateWorktree(wt, ctx, {
			headSha: pr.headSha,
			mergeBase,
			prNumber: pr.number,
			untrusted: false,
		});
		if (updated.status !== "ok") {
			await wt.release();
			return null;
		}
		const session = toolEnvForCheckout(
			{ path: wt.path, baseSha: pr.baseSha, headSha: pr.headSha },
			files,
		);
		return {
			env: session.env,
			dispose: async () => {
				await session.dispose();
				await wt.release();
			},
		};
	} catch (err) {
		await wt.release().catch(() => undefined);
		throw err;
	}
}
