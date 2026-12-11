import type { PullFile } from "../review.js";
import {
	type ToolSession,
	toolEnvForCheckout,
} from "../reviewer-tools/checkout-env.js";
import type { ToolEnv } from "../reviewer-tools/tool-set.js";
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

function notOpened(pr: ToolPr, reason: string): null {
	console.log("reviewer tools not opened", { pr: pr.number, reason });
	return null;
}

const releaseQuietly = (wt: { release(): Promise<void> }) =>
	wt.release().catch((error) => {
		console.error("worktree lease release failed", error);
	});

/**
 * Checks out a PR into the worktree pool and opens reviewer tools over it. Returns null
 * when the PR should be reviewed from the diff alone: untrusted author, a head SHA the
 * remote no longer has, no merge base, a full pool, or a checkout that did not complete.
 * Each of those logs its reason. An aborted `signal` stops the opening between steps; it cannot interrupt a clone or fetch already running. The tools' base side is the merge base, the commit the
 * PR's diff is anchored to, not the current tip of the base branch. `dispose` removes the
 * base-side worktree and always releases the lease.
 */
export async function openToolsForPr(
	ctx: CacheContext,
	pr: ToolPr,
	files: PullFile[],
	signal?: AbortSignal,
	extras?: Pick<ToolEnv, "github" | "pr">,
): Promise<ToolSession | null> {
	const abandoned = () => signal?.aborted === true;
	if (!pr.trusted) return notOpened(pr, "author is not trusted");
	await ensureCache(ctx);
	if (abandoned()) return notOpened(pr, "caller stopped waiting");
	const fetched = await fetchPr(ctx, pr);
	if (fetched.status === "stale") return notOpened(pr, "head SHA is gone");
	if (abandoned()) return notOpened(pr, "caller stopped waiting");
	const mergeBase = await resolveMergeBase(ctx, pr.baseSha, pr.headSha);
	if (mergeBase === null) return notOpened(pr, "no merge base");
	const wt = await leaseWorktree(
		ctx,
		{ number: pr.number, mergeBase },
		MAX_WORKTREES,
	);
	if (wt === null) return notOpened(pr, "worktree pool is full");
	if (abandoned()) {
		await releaseQuietly(wt);
		return notOpened(pr, "caller stopped waiting");
	}
	let session: ToolSession;
	try {
		const updated = await updateWorktree(wt, ctx, {
			headSha: pr.headSha,
			mergeBase,
			prNumber: pr.number,
			untrusted: true,
		});
		if (updated.status !== "ok") {
			await releaseQuietly(wt);
			return notOpened(
				pr,
				`worktree checkout failed: ${updated.status}: ${updated.error.message}`,
			);
		}
		const checkout = {
			path: wt.path,
			baseSha: mergeBase,
			headSha: pr.headSha,
			scratchDir: ctx.layout.tmpDir,
			gitEnv: { ...ctx.env, GIT_NO_REPLACE_OBJECTS: "1" },
		};
		session = extras
			? toolEnvForCheckout(checkout, files, undefined, extras)
			: toolEnvForCheckout(checkout, files);
	} catch (error) {
		await releaseQuietly(wt);
		throw error;
	}
	return {
		env: session.env,
		dispose: async () => {
			try {
				await session.dispose();
			} finally {
				await wt.release();
			}
		},
	};
}
