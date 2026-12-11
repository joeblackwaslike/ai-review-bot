import type { ReviewerId } from "../reviewer-id.js";
import type { KvClient } from "./kv.js";
import { diffReactions, type OctokitLike } from "./reactions.js";
import {
	appendFeedbackEvent,
	listActiveComments,
	markPolled,
	prune,
} from "./store.js";
import type { PostedCommentRecord } from "./types.js";

export interface PollDeps {
	kv: KvClient;
	getOctokit: (
		reviewer: ReviewerId,
		installationId: number,
	) => Promise<OctokitLike>;
	nowMs: number;
	/** Wall-clock time (`Date.now()` scale) after which no new comment is started; the rest wait for the next run. */
	deadlineMs?: number | undefined;
}

const POLL_CONCURRENCY = 8;
const RECORD_TIMEOUT_MS = 8_000;
const STAMP_TIMEOUT_MS = 2_000;

function withTimeout<T>(
	work: Promise<T>,
	ms: number,
	what: string,
): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new Error(`${what} timed out after ${ms}ms`));
		}, ms);
	});
	return Promise.race([work, timeout]).finally(() => {
		clearTimeout(timer);
	});
}

/** One poll pass: for each active comment, fetch reactions, append new verdict events, persist
 * last-seen, then prune expired comments. Comments are served longest-unpolled first, a few at
 * a time, and none is started after `deadlineMs`, so a large set finishes inside the function
 * limit and the remainder is first in line next run. Per-comment failures are logged and
 * skipped. If event-append partially fails for a comment, markPolled is skipped and its
 * already-appended events may duplicate on the next pass (accepted rare-failure tradeoff). */
export async function runFeedbackPoll(deps: PollDeps): Promise<{
	polled: number;
	deferred: number;
	events: number;
	pruned: number;
}> {
	const { kv, getOctokit, nowMs, deadlineMs } = deps;
	const records = (await listActiveComments(kv, nowMs)).sort(
		(a, b) => (a.lastPolledAtMs ?? 0) - (b.lastPolledAtMs ?? 0),
	);
	const octokits = new Map<string, ReturnType<typeof getOctokit>>();
	const octokitFor = (reviewer: ReviewerId, installationId: number) => {
		const key = `${reviewer}:${installationId}`;
		let pending = octokits.get(key);
		if (!pending) {
			pending = getOctokit(reviewer, installationId);
			octokits.set(key, pending);
			pending.catch(() => octokits.delete(key));
		}
		return pending;
	};
	let events = 0;
	let polled = 0;
	let next = 0;

	async function pollOne(
		record: PostedCommentRecord,
		attempt: { abandoned: boolean },
	): Promise<void> {
		const octokit = await octokitFor(record.reviewer, record.installationId);
		const { events: newEvents, lastSeen } = await diffReactions(
			octokit,
			record,
			nowMs,
		);
		for (const event of newEvents) {
			if (attempt.abandoned) return;
			await appendFeedbackEvent(kv, event);
			events++;
		}
		if (attempt.abandoned) return;
		await markPolled(kv, record, lastSeen, nowMs);
	}

	async function worker(): Promise<void> {
		while (next < records.length) {
			if (deadlineMs !== undefined && Date.now() >= deadlineMs) return;
			const record = records[next++] as PostedCommentRecord;
			polled++;
			const attempt = { abandoned: false };
			try {
				await withTimeout(
					pollOne(record, attempt),
					RECORD_TIMEOUT_MS,
					`comment ${record.commentId}`,
				);
			} catch (error) {
				attempt.abandoned = true;
				console.error("feedback poll: comment failed", {
					commentId: record.commentId,
					reviewer: record.reviewer,
					err: error,
				});
				await withTimeout(
					markPolled(kv, record, record.lastSeenReactions, nowMs),
					STAMP_TIMEOUT_MS,
					`stamp ${record.commentId}`,
				).catch(() => undefined);
			}
		}
	}

	await Promise.all(Array.from({ length: POLL_CONCURRENCY }, worker));

	const deferred = records.length - polled;
	if (deferred > 0) {
		console.warn("feedback poll: deadline reached, comments deferred", {
			deferred,
			polled,
		});
	}
	const pruned = await prune(kv, nowMs);
	return { polled, deferred, events, pruned };
}
