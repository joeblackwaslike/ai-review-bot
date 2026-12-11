import { isDeepStrictEqual } from "node:util";
import {
	type Lease,
	LeaseConflictError,
	type RunRecord,
	type RunStore,
} from "./run-store.js";
import { type StoredSubmission, storedSubmissionSchema } from "./submission.js";

export type { StoredSubmission } from "./submission.js";

export const POST_TIMEOUT_MS = 30_000;
export const LOOKUP_WINDOW_MS = 10 * 60_000;
export const LOOKUP_POLL_MS = 15_000;
export const RESCAN_DELAY_MS = 15 * 60_000;
const MAX_POSTS = 2;

/** Name and status or code only, never the message, which can carry payload. */
interface ErrorInfo {
	errorName: string;
	errorStatus?: number;
	errorCode?: string;
}

export type PostEvent =
	| { type: "review_post_attempt"; runId: string }
	| { type: "review_post_ambiguous"; runId: string; lookupDeadline: number }
	| { type: "review_post_unresolved"; runId: string }
	| { type: "review_found_by_marker"; runId: string; reviewId: number }
	| { type: "duplicate_review"; runId: string; reviewIds: number[] }
	| ({ type: "duplicate_scan_failed"; runId: string } & ErrorInfo)
	| ({ type: "rescan_schedule_failed"; runId: string } & ErrorInfo)
	| {
			type: "review_post_lookup_failed";
			runId: string;
			postStatus?: number | undefined;
			postErrorName: string;
			lookupErrorName: string;
	  }
	| { type: "submission_differs"; runId: string };

export interface PostDeps {
	/** Reviews on `headSha` whose body carries `marker`. Must paginate to the
	 * end and THROW when the answer is inconclusive. Returning `[]` means
	 * "checked everything, none found", never "could not check". */
	listReviewsWithMarker(
		headSha: string,
		marker: string,
	): Promise<{ id: number }[]>;
	/** The adapter must enforce `options.signal`, and must not reuse
	 * `postReviewWithRetry` unchanged: its internal retries and its own marker
	 * would add POSTs inside this state machine's attempt budget. */
	createReview(
		submission: StoredSubmission,
		options: { signal: AbortSignal },
	): Promise<{ id: number }>;
	clock(): number;
	/** Observability only. A throw or rejection is swallowed and never alters a step. */
	emit(event: PostEvent): void | Promise<void>;
	/** Schedules a delayed duplicate re-scan each time a POST attempt starts, so
	 * the last one lands 15 minutes after the last attempt. A run can therefore
	 * have several re-scans, and the handler must be idempotent: it only lists
	 * and reports. It must list marked
	 * reviews whatever the run state (including `unresolved` and `failed`) with
	 * `scanForDuplicates`, and may re-enter `postWithState` to record a late
	 * review of an unresolved run. It never posts. */
	scheduleRescan(runId: string, atMs: number): Promise<void> | void;
}

export type PostResult =
	| { status: "posted"; reviewId: number }
	| { status: "unresolved" }
	| { status: "failed" }
	| { status: "pending"; retryAtMs: number; reason: "lookup_window" };

type PostingErrorKind =
	| "missing_record"
	| "no_submission"
	| "invalid_submission"
	| "bad_state"
	| "rejected"
	| "unclassified";

/** A post that cannot proceed. `rejected` means GitHub definitively refused and
 * the run is `failed`; `unclassified` leaves the run in `posting`. The message
 * carries no payload; the original error is on `cause`. */
export class PostingError extends Error {
	constructor(
		readonly runId: string,
		readonly kind: PostingErrorKind,
		detail: string,
		options?: ErrorOptions,
	) {
		super(`posting run ${runId}: ${kind} (${detail})`, options);
		this.name = "PostingError";
	}
}

export const runMarker = (runId: string): string =>
	`<!-- ai-review:run=${runId} -->`;

const AMBIGUOUS_NAMES = new Set(["AbortError", "TimeoutError"]);
const AMBIGUOUS_CODES = new Set(["ECONNRESET", "ETIMEDOUT", "EPIPE"]);

interface ErrorShape {
	name?: unknown;
	code?: unknown;
	message?: unknown;
	status?: unknown;
	response?: { status?: unknown; headers?: Record<string, unknown> };
}

function statusOf(error: unknown): number | undefined {
	const shape = error as ErrorShape | null;
	const raw = shape?.status ?? shape?.response?.status;
	const status = typeof raw === "string" ? Number(raw) : raw;
	return typeof status === "number" && Number.isInteger(status)
		? status
		: undefined;
}

function hasRateLimitSignal(error: unknown): boolean {
	const shape = error as ErrorShape;
	const headers = shape.response?.headers ?? {};
	return (
		headers["retry-after"] !== undefined ||
		String(headers["x-ratelimit-remaining"]) === "0" ||
		/rate limit|abuse/i.test(String(shape.message))
	);
}

function classify(error: unknown): "ambiguous" | "definitive" | "unknown" {
	const shape = (error ?? {}) as ErrorShape;
	const status = statusOf(error);
	if (status !== undefined) {
		if (status >= 500 || status === 408 || status === 429) return "ambiguous";
		if (status === 403 && hasRateLimitSignal(error)) return "ambiguous";
		if (status >= 400 && status < 500) return "definitive";
	}
	const code = typeof shape.code === "string" ? shape.code : "";
	if (
		AMBIGUOUS_NAMES.has(String(shape.name)) ||
		AMBIGUOUS_CODES.has(code) ||
		code.startsWith("UND_ERR_") ||
		/fetch failed/i.test(String(shape.message))
	)
		return "ambiguous";
	return "unknown";
}

const nameOf = (error: unknown): string =>
	error instanceof Error ? error.name : typeof error;

function describeError(error: unknown): ErrorInfo {
	const status = statusOf(error);
	const code = (error as ErrorShape | null)?.code;
	return {
		errorName: nameOf(error),
		...(status !== undefined && { errorStatus: status }),
		...(typeof code === "string" && { errorCode: code }),
	};
}

function safeEmit(deps: Pick<PostDeps, "emit">, event: PostEvent): void {
	try {
		void Promise.resolve(deps.emit(event)).catch(() => undefined);
	} catch {
		return;
	}
}

async function scheduleRescanSafely(
	deps: PostDeps,
	runId: string,
): Promise<boolean> {
	try {
		await deps.scheduleRescan(runId, deps.clock() + RESCAN_DELAY_MS);
		return true;
	} catch (error) {
		safeEmit(deps, {
			type: "rescan_schedule_failed",
			runId,
			...describeError(error),
		});
		return false;
	}
}

/** Persists the exact payload that a later `postWithState` will send, while the
 * run is still `collected`. Once a submission is stored it is never replaced; a
 * differing second payload only emits `submission_differs`. */
export async function storeSubmission(
	deps: Pick<PostDeps, "emit" | "clock">,
	store: RunStore,
	lease: Lease,
	runId: string,
	submission: StoredSubmission,
): Promise<void> {
	const record = await store.get(runId);
	if (!record) throw new PostingError(runId, "missing_record", "no record");
	if (record.submission) {
		const normalized = storedSubmissionSchema.safeParse(submission);
		if (
			!isDeepStrictEqual(
				record.submission,
				JSON.parse(
					JSON.stringify(normalized.success ? normalized.data : submission),
				),
			)
		)
			safeEmit(deps, { type: "submission_differs", runId });
		return;
	}
	if (record.state !== "collected")
		throw new PostingError(runId, "bad_state", record.state);
	const parsed = storedSubmissionSchema.safeParse(submission);
	if (!parsed.success)
		throw new PostingError(runId, "invalid_submission", "schema mismatch");
	if (!parsed.data.body.includes(runMarker(runId)))
		throw new PostingError(runId, "invalid_submission", "run marker missing");
	await store.put(
		runId,
		{ ...record, submission: parsed.data, updatedAt: deps.clock() },
		lease,
	);
}

/** Lists reviews carrying the run marker and emits `duplicate_review` for more
 * than one. Never posts. Throws when the lookup does. */
export async function scanForDuplicates(
	deps: Pick<PostDeps, "listReviewsWithMarker" | "emit">,
	runId: string,
	headSha: string,
): Promise<void> {
	const ids = (await deps.listReviewsWithMarker(headSha, runMarker(runId)))
		.map((review) => review.id)
		.sort((a, b) => a - b);
	if (ids.length > 1)
		safeEmit(deps, { type: "duplicate_review", runId, reviewIds: ids });
}

/** One re-entrant step of the posting state machine. The caller holds the run's
 * lease and runs one step at a time; two concurrent steps on the same lease
 * are outside the contract. Reads the stored
 * submission, looks up the run marker before any POST, and posts the stored
 * payload at most twice in total: once, and once more only after a lookup
 * window closed with no marked review. A second ambiguous outcome is
 * `unresolved`. Returns `pending` while a lookup window is open so the caller
 * can republish itself at `retryAtMs`. */
export async function postWithState(
	deps: PostDeps,
	store: RunStore,
	lease: Lease,
	runId: string,
): Promise<PostResult> {
	const record = await store.get(runId);
	if (!record) throw new PostingError(runId, "missing_record", "no record");
	if (record.state === "posted" && record.postedReviewId !== undefined) {
		const attempts = record.attempts ?? 0;
		if (
			(record.rescanScheduledFor ?? 0) < attempts &&
			(await scheduleRescanSafely(deps, runId))
		)
			await store.put(
				runId,
				{ ...record, rescanScheduledFor: attempts, updatedAt: deps.clock() },
				lease,
			);
		return { status: "posted", reviewId: record.postedReviewId };
	}
	if (record.state === "failed") return { status: "failed" };
	if (
		record.state !== "collected" &&
		record.state !== "unresolved" &&
		record.state !== "posting" &&
		record.state !== "posting_unknown"
	)
		throw new PostingError(runId, "bad_state", record.state);
	const { submission } = record;
	if (!submission) throw new PostingError(runId, "no_submission", record.state);

	let current: RunRecord =
		record.state === "posting" && record.attempts === undefined
			? { ...record, attempts: 1 }
			: record;
	const write = async (patch: Partial<RunRecord>) => {
		const next = { ...current, ...patch, updatedAt: deps.clock() };
		await store.put(runId, next, lease);
		current = next;
	};
	const emit = (event: PostEvent) => {
		safeEmit(deps, event);
	};
	const marked = async () =>
		(await deps.listReviewsWithMarker(submission.headSha, runMarker(runId)))
			.map((review) => review.id)
			.sort((a, b) => a - b);
	const scheduleFor = async (attempt: number): Promise<number | undefined> => {
		const scheduled = current.rescanScheduledFor;
		if ((scheduled ?? 0) >= attempt) return scheduled;
		return (await scheduleRescanSafely(deps, runId)) ? attempt : scheduled;
	};
	const catchUpRescan = async () => {
		const scheduled = await scheduleFor(current.attempts ?? 0);
		if (scheduled !== current.rescanScheduledFor)
			await write({ rescanScheduledFor: scheduled });
	};
	const pending = (deadline: number): PostResult => ({
		status: "pending",
		retryAtMs: Math.min(deps.clock() + LOOKUP_POLL_MS, deadline),
		reason: "lookup_window",
	});
	const recordPosted = async (reviewId: number): Promise<PostResult> => {
		const rescanScheduledFor = await scheduleFor(
			Math.max(current.attempts ?? 0, 1),
		);
		await write({
			state: "posted",
			postedReviewId: reviewId,
			lookupDeadline: undefined,
			rejectedStatus: undefined,
			rescanScheduledFor,
		});
		try {
			await scanForDuplicates(deps, runId, submission.headSha);
		} catch (error) {
			emit({ type: "duplicate_scan_failed", runId, ...describeError(error) });
		}
		return { status: "posted", reviewId };
	};
	const openWindow = async (rejectedStatus?: number): Promise<PostResult> => {
		const deadline = deps.clock() + LOOKUP_WINDOW_MS;
		await write({
			state: "posting_unknown",
			lookupDeadline: deadline,
			rejectedStatus: rejectedStatus ?? current.rejectedStatus,
		});
		if (rejectedStatus === undefined)
			emit({ type: "review_post_ambiguous", runId, lookupDeadline: deadline });
		return pending(deadline);
	};
	const giveUp = async (): Promise<PostResult> => {
		await write({ state: "unresolved", lookupDeadline: undefined });
		emit({ type: "review_post_unresolved", runId });
		return { status: "unresolved" };
	};

	const [existing] = await marked();
	if (existing !== undefined) {
		emit({ type: "review_found_by_marker", runId, reviewId: existing });
		return recordPosted(existing);
	}

	await catchUpRescan();
	if (current.state === "unresolved") return { status: "unresolved" };
	if (current.state === "posting") return openWindow();
	if (current.state === "posting_unknown") {
		const deadline = current.lookupDeadline;
		if (deadline === undefined) return openWindow();
		if (deps.clock() < deadline) return pending(deadline);
	}

	if (current.rejectedStatus !== undefined) {
		const status = current.rejectedStatus;
		await write({ state: "failed", lookupDeadline: undefined });
		throw new PostingError(runId, "rejected", `status ${status}`, {
			cause: Object.assign(new Error("GitHub refused the stored review"), {
				status,
			}),
		});
	}

	const posts = current.attempts ?? 0;
	if (posts >= MAX_POSTS) return giveUp();
	const rescanScheduledFor = await scheduleFor(posts + 1);
	await write({
		state: "posting",
		attempts: posts + 1,
		lookupDeadline: undefined,
		rescanScheduledFor,
	});
	if (!(await store.renewLease(lease))) throw new LeaseConflictError(runId);
	emit({ type: "review_post_attempt", runId });

	let created: unknown;
	try {
		created = await deps.createReview(submission, {
			signal: AbortSignal.timeout(POST_TIMEOUT_MS),
		});
	} catch (error) {
		const kind = classify(error);
		if (kind === "ambiguous") return openWindow();
		if (kind === "unknown")
			throw new PostingError(runId, "unclassified", nameOf(error), {
				cause: error,
			});
		let landed: number | undefined;
		try {
			[landed] = await marked();
		} catch (lookupError) {
			emit({
				type: "review_post_lookup_failed",
				runId,
				postStatus: statusOf(error),
				postErrorName: nameOf(error),
				lookupErrorName: nameOf(lookupError),
			});
			return openWindow(statusOf(error));
		}
		if (landed !== undefined) {
			emit({ type: "review_found_by_marker", runId, reviewId: landed });
			return recordPosted(landed);
		}
		await write({ state: "failed", lookupDeadline: undefined });
		throw new PostingError(runId, "rejected", `status ${statusOf(error)}`, {
			cause: error,
		});
	}
	const id = (created as { id?: unknown } | null)?.id;
	if (typeof id !== "number" || !Number.isInteger(id)) return openWindow();
	return recordPosted(id);
}
