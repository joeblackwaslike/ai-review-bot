import type { Lease, RunStore } from "./run-store.js";
import type { StoredSubmission } from "./submission.js";

export type { StoredSubmission } from "./submission.js";

export const POST_TIMEOUT_MS = 30_000;
export const LOOKUP_WINDOW_MS = 10 * 60_000;
export const LOOKUP_POLL_MS = 15_000;
export const RESCAN_DELAY_MS = 15 * 60_000;

export type PostEvent =
	| { type: "review_post_attempt"; runId: string }
	| { type: "review_post_ambiguous"; runId: string; lookupDeadline: number }
	| { type: "review_found_by_marker"; runId: string; reviewId: number }
	| { type: "duplicate_review"; runId: string; reviewIds: number[] };

export interface PostDeps {
	listReviewsWithMarker(
		headSha: string,
		marker: string,
	): Promise<{ id: number }[]>;
	createReview(
		submission: StoredSubmission,
		options: { timeoutMs: number },
	): Promise<{ id: number }>;
	clock(): number;
	emit(event: PostEvent): void;
	scheduleRescan(runId: string, atMs: number): Promise<void> | void;
}

export type PostResult =
	| { status: "posted"; reviewId: number }
	| { status: "pending"; retryAtMs: number; reason: "lookup_window" };

/** A post that cannot proceed, or that GitHub definitively refused. The run is
 * left in a terminal state when GitHub refused; the message carries no payload. */
export class PostingError extends Error {
	constructor(
		readonly runId: string,
		readonly kind:
			| "missing_record"
			| "no_submission"
			| "bad_state"
			| "rejected",
		detail: string,
	) {
		super(`posting run ${runId}: ${kind} (${detail})`);
		this.name = "PostingError";
	}
}

export const runMarker = (runId: string) => `<!-- ai-review:run=${runId} -->`;

function isAmbiguous(error: unknown): boolean {
	const status = (error as { status?: unknown } | null)?.status;
	if (typeof status !== "number") return true;
	return status >= 500 || status === 408 || status === 429;
}

/** Persists the exact payload that a later `postWithState` will send, before
 * the run enters `posting`. Re-running with the same record keeps the first copy. */
export async function storeSubmission(
	store: RunStore,
	lease: Lease,
	runId: string,
	submission: StoredSubmission,
	nowMs: number,
): Promise<void> {
	const record = await store.get(runId);
	if (record?.state !== "collected")
		throw new PostingError(runId, "bad_state", record?.state ?? "none");
	if (!submission.body.includes(runMarker(runId)))
		throw new PostingError(runId, "no_submission", "run marker missing");
	if (record.submission) return;
	await store.put(runId, { ...record, submission, updatedAt: nowMs }, lease);
}

/** Lists reviews carrying the run marker and emits `duplicate_review` for more
 * than one. Never posts. Safe to call from the delayed re-scan. */
export async function scanForDuplicates(
	deps: PostDeps,
	runId: string,
	headSha: string,
): Promise<void> {
	const reviews = await deps.listReviewsWithMarker(headSha, runMarker(runId));
	if (reviews.length > 1)
		deps.emit({
			type: "duplicate_review",
			runId,
			reviewIds: reviews.map((review) => review.id),
		});
}

/** One re-entrant step of the posting state machine. Reads the stored
 * submission, looks up the run marker before any POST, and posts the stored
 * payload at most once per lookup window. Returns `pending` while a lookup
 * window is open so the caller can republish itself at `retryAtMs`. */
export async function postWithState(
	deps: PostDeps,
	store: RunStore,
	lease: Lease,
	runId: string,
	nowMs: number = deps.clock(),
): Promise<PostResult> {
	const record = await store.get(runId);
	if (!record) throw new PostingError(runId, "missing_record", "no record");
	if (record.state === "posted" && record.postedReviewId !== undefined)
		return { status: "posted", reviewId: record.postedReviewId };
	if (
		record.state !== "collected" &&
		record.state !== "posting" &&
		record.state !== "posting_unknown"
	)
		throw new PostingError(runId, "bad_state", record.state);
	const { submission } = record;
	if (!submission) throw new PostingError(runId, "no_submission", record.state);

	const write = (patch: Partial<typeof record>) =>
		store.put(runId, { ...record, ...patch, updatedAt: nowMs }, lease);
	const pending = (deadline: number): PostResult => ({
		status: "pending",
		retryAtMs: Math.min(nowMs + LOOKUP_POLL_MS, deadline),
		reason: "lookup_window",
	});
	const recordPosted = async (reviewId: number): Promise<PostResult> => {
		await write({
			state: "posted",
			postedReviewId: reviewId,
			lookupDeadline: undefined,
		});
		await deps.scheduleRescan(runId, nowMs + RESCAN_DELAY_MS);
		await scanForDuplicates(deps, runId, submission.headSha);
		return { status: "posted", reviewId };
	};
	const openWindow = async (): Promise<PostResult> => {
		const deadline = nowMs + LOOKUP_WINDOW_MS;
		await write({ state: "posting_unknown", lookupDeadline: deadline });
		return pending(deadline);
	};

	const found = await deps.listReviewsWithMarker(
		submission.headSha,
		runMarker(runId),
	);
	const first = found[0];
	if (first) {
		deps.emit({ type: "review_found_by_marker", runId, reviewId: first.id });
		return recordPosted(first.id);
	}

	if (record.state === "posting") {
		deps.emit({
			type: "review_post_ambiguous",
			runId,
			lookupDeadline: nowMs + LOOKUP_WINDOW_MS,
		});
		return openWindow();
	}
	if (
		record.state === "posting_unknown" &&
		nowMs < (record.lookupDeadline ?? Number.POSITIVE_INFINITY)
	)
		return pending(record.lookupDeadline ?? nowMs);

	await write({ state: "posting", lookupDeadline: undefined });
	deps.emit({ type: "review_post_attempt", runId });
	let created: { id: number };
	try {
		created = await deps.createReview(submission, {
			timeoutMs: POST_TIMEOUT_MS,
		});
	} catch (error) {
		if (isAmbiguous(error)) {
			deps.emit({
				type: "review_post_ambiguous",
				runId,
				lookupDeadline: nowMs + LOOKUP_WINDOW_MS,
			});
			return openWindow();
		}
		await write({ state: "failed", lookupDeadline: undefined });
		throw new PostingError(
			runId,
			"rejected",
			`status ${(error as { status?: number }).status}`,
		);
	}
	return recordPosted(created.id);
}
