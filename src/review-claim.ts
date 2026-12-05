import type { KvClient } from "./feedback/kv.js";

interface ReviewClaim {
	runId: string;
	startedAt: string;
}

async function ownedBy(
	kv: KvClient,
	key: string,
	runId: string,
): Promise<boolean> {
	const raw = await kv.get(key);
	if (raw === null) return false;
	try {
		return (JSON.parse(raw) as Partial<ReviewClaim>).runId === runId;
	} catch {
		return false;
	}
}

/** Takes the per-commit claim for `runId`. False when another run holds it. */
export function acquireReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
	ttlSeconds: number,
): Promise<boolean> {
	const claim: ReviewClaim = { runId, startedAt: new Date().toISOString() };
	return kv.setNx(key, JSON.stringify(claim), ttlSeconds);
}

/** Extends the claim's TTL, only while `runId` still owns it. */
export async function renewReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
	ttlSeconds: number,
): Promise<boolean> {
	const raw = await kv.get(key);
	if (raw === null || !(await ownedBy(kv, key, runId))) return false;
	await kv.set(key, raw, ttlSeconds);
	return true;
}

/** Deletes the claim only if `runId` owns it. Get-then-del is not atomic (no
 * Lua on this client); the TTL bounds the damage of a lost race. */
export async function releaseReviewClaim(
	kv: KvClient,
	key: string,
	runId: string,
): Promise<boolean> {
	if (!(await ownedBy(kv, key, runId))) return false;
	await kv.del(key);
	return true;
}
