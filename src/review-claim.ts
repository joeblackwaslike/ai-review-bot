import type { KvClient } from "./feedback/kv.js";
import {
	CLAIM_ACQUIRE,
	CLAIM_RELEASE,
	CLAIM_RENEW,
} from "./feedback/kv-scripts.js";

/** Takes the per-commit claim for `runId`, or refreshes it when `runId` already
 * holds it (a retry of the same run). False when another run holds it. A legacy
 * plain-timestamp claim belongs to no run and simply expires by TTL. */
export async function acquireReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
	ttlSeconds: number,
): Promise<boolean> {
	const value = JSON.stringify({ runId, startedAt: new Date().toISOString() });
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
