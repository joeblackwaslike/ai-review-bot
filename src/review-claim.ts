import type { KvClient } from "./feedback/kv.js";
import {
	CLAIM_ACQUIRE,
	CLAIM_RELEASE,
	CLAIM_RENEW,
} from "./feedback/kv-scripts.js";

function assertTtl(ttlSeconds: number): void {
	if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0)
		throw new RangeError(
			`claim TTL must be a positive integer, got ${ttlSeconds}`,
		);
}

/** Takes the per-commit claim for `runId`; false when anything already holds it,
 * including `runId` itself, so overlapping deliveries of one message cannot both
 * review. With `resume`, a claim already held by `runId` is refreshed and taken
 * again (a retry of a crashed run). A legacy plain-timestamp claim belongs to no
 * run and simply expires by TTL. */
export async function acquireReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
	ttlSeconds: number,
	{ resume = false }: { resume?: boolean } = {},
): Promise<boolean> {
	assertTtl(ttlSeconds);
	const value = JSON.stringify({ runId, startedAt: new Date().toISOString() });
	if (!resume) return kv.setNx(key, value, ttlSeconds);
	const result = await kv.eval(
		CLAIM_ACQUIRE,
		[key],
		[runId, value, String(ttlSeconds)],
	);
	return result === 1;
}

/** Extends the claim's TTL, only while `runId` still owns it. */
export async function renewReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
	ttlSeconds: number,
): Promise<boolean> {
	assertTtl(ttlSeconds);
	return (await kv.eval(CLAIM_RENEW, [key], [runId, String(ttlSeconds)])) === 1;
}

/** Deletes the claim only if `runId` owns it. */
export async function releaseReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
): Promise<boolean> {
	return (await kv.eval(CLAIM_RELEASE, [key], [runId])) === 1;
}

/** The per-commit claim key shared by the diff-only and sandbox review paths. */
export function reviewClaimKey(
	provider: string,
	owner: string,
	repo: string,
	pullNumber: number,
	headSha: string,
): string {
	return `review-claim:${provider}:${owner}/${repo}#${pullNumber}@${headSha}`;
}
