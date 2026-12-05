import { reviewerFromLegacy } from "../reviewer-id.js";
import type { KvClient } from "./kv.js";
import type { FeedbackEvent, PostedCommentRecord, Verdict } from "./types.js";

const POLL_SET = "fb:poll";
const EVENTS_LIST = "fb:events";
const READ_CONCURRENCY = 25;
const DEL_BATCH = 200;
const PRUNE_LIMIT = 2000;

function ref(provider: string, commentId: number): string {
	return `${provider}:${commentId}`;
}

function cmtKey(provider: string, commentId: number): string {
	return `fb:cmt:${provider}:${commentId}`;
}

function ttlSeconds(expiresAtMs: number, nowMs: number): number {
	return Math.max(1, Math.ceil((expiresAtMs - nowMs) / 1000));
}

export function normalizeRecord(
	raw: Omit<PostedCommentRecord, "reviewer"> &
		Partial<Pick<PostedCommentRecord, "reviewer">>,
): PostedCommentRecord {
	return { ...raw, reviewer: raw.reviewer ?? reviewerFromLegacy(raw.provider) };
}

export async function recordPostedComment(
	kv: KvClient,
	record: PostedCommentRecord,
	nowMs: number,
): Promise<void> {
	await kv.set(
		cmtKey(record.provider, record.commentId),
		JSON.stringify(record),
		ttlSeconds(record.expiresAtMs, nowMs),
	);
	await kv.zadd(
		POLL_SET,
		record.expiresAtMs,
		ref(record.provider, record.commentId),
	);
}

export async function listActiveComments(
	kv: KvClient,
	nowMs: number,
): Promise<PostedCommentRecord[]> {
	const refs = await kv.zrangebyscore(POLL_SET, nowMs, "+inf");
	const out: PostedCommentRecord[] = [];
	for (let i = 0; i < refs.length; i += READ_CONCURRENCY) {
		const raws = await Promise.all(
			refs.slice(i, i + READ_CONCURRENCY).map((r) => {
				const sep = r.indexOf(":");
				return kv.get(cmtKey(r.slice(0, sep), Number(r.slice(sep + 1))));
			}),
		);
		for (const raw of raws) {
			if (raw) out.push(normalizeRecord(JSON.parse(raw)));
		}
	}
	return out;
}

export async function markPolled(
	kv: KvClient,
	record: PostedCommentRecord,
	lastSeenReactions: Record<string, Verdict>,
	nowMs: number,
): Promise<void> {
	const updated: PostedCommentRecord = {
		...record,
		lastSeenReactions,
		lastPolledAtMs: nowMs,
	};
	await kv.set(
		cmtKey(record.provider, record.commentId),
		JSON.stringify(updated),
		ttlSeconds(record.expiresAtMs, nowMs),
	);
}

export async function appendFeedbackEvent(
	kv: KvClient,
	event: FeedbackEvent,
): Promise<void> {
	await kv.lpush(EVENTS_LIST, JSON.stringify(event));
}

/** Remove comments whose expiry is strictly before now (score < now). Returns count removed. */
export async function prune(kv: KvClient, nowMs: number): Promise<number> {
	const expired = (await kv.zrangebyscore(POLL_SET, "-inf", `(${nowMs}`)).slice(
		0,
		PRUNE_LIMIT,
	);
	for (let i = 0; i < expired.length; i += DEL_BATCH) {
		await kv.del(
			...expired.slice(i, i + DEL_BATCH).map((r) => {
				const sep = r.indexOf(":");
				return cmtKey(r.slice(0, sep), Number(r.slice(sep + 1)));
			}),
		);
	}
	return kv.zremrangebyscore(POLL_SET, "-inf", `(${nowMs}`);
}
