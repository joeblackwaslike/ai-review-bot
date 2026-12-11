import { buildCheckRunPayload } from "../check-run.js";
import { sumCost } from "../models.js";
import type { TokenUsage } from "../review.js";
import {
	FINISH_RESERVE_MS,
	VERCEL_FUNCTION_LIMIT_MS,
} from "../review-deadline.js";
import type { ReviewerId } from "../reviewer-id.js";
import {
	FindingsFileSchema,
	type JobInput,
	type JobStatus,
} from "../sandbox-job/protocol.js";
import { renderSandboxDecision } from "../sandbox-job/render.js";
import {
	DEFAULT_LIMITS,
	parseFindingsJson,
	RunRejectedError,
	type TrustedDiff,
	validateFindings,
} from "../sandbox-job/validate.js";
import type { ReviewRunMessage } from "../scheduler.js";
import type {
	JobRecord,
	RunInput,
	SandboxEvent,
	SlotRecord,
} from "./backend.js";
import { sanitizeLaunchText } from "./backend.js";
import {
	type PostDeps,
	PostingError,
	type PostResult,
	postWithState,
	runMarker,
	type StoredSubmission,
	storeSubmission,
} from "./posting.js";
import type { Reentry } from "./reentry.js";
import {
	type Lease,
	LeaseConflictError,
	type RunRecord,
	type RunStore,
} from "./run-store.js";

/** How a run ended: `posted` reached or passed posting, `fallback` ran or queued the diff-only review, `superseded` means the head moved or another invocation owns the run. */
export type SandboxReviewResult = "posted" | "fallback" | "superseded";

const LEASE_TTL_MS = 120_000;
const LEASE_HEARTBEAT_MS = LEASE_TTL_MS / 3;
const BUSY_RETRY_MS = 30_000;
const DIFF_ONLY_NEED_MS = 300_000;
const HEAD_CHECK_EVERY_MS = 30_000;
const REFRESH_EVERY_MS = 5 * 60_000;
const JOB_GRACE_MS = 60_000;
const DETAIL_CHARS = 200;
const POSTING_STATES = new Set<RunRecord["state"]>([
	"posting",
	"posting_unknown",
	"posted",
	"unresolved",
	"failed",
]);

/** The slice of `SandboxBackend` this runner drives. */
export interface SandboxReviewBackend {
	acquireSlot(input: RunInput): Promise<SlotRecord>;
	startJob(slot: SlotRecord, input: JobInput): Promise<JobRecord>;
	pollJob(job: JobRecord): Promise<JobStatus>;
	collect(job: JobRecord): Promise<Uint8Array>;
	cancelJob(job: JobRecord): Promise<void>;
	releaseSlot(slot: SlotRecord): Promise<void>;
	recoverRun(
		runId: string,
	): Promise<{ slot: SlotRecord; job?: JobRecord } | null>;
}

/** Everything the orchestrator fetched and decided before the job starts. */
export interface PreparedRun {
	runInput: RunInput;
	jobInput: JobInput;
	trustedDiff: TrustedDiff;
	trusted: {
		commentPrefix: string;
		reviewCount: number;
		headSha: string;
		reviewer: ReviewerId;
		model: string;
		notices?: string[];
	};
}

/** What admission decided: run the job, drop the run, or route the PR to diff-only with a reason. */
export type Preparation =
	| { kind: "ready"; run: PreparedRun }
	| { kind: "superseded" }
	| { kind: "diff-only"; reason: string };

/** The per-commit review claim, held by the run id. */
export interface ReviewClaim {
	acquire(): Promise<boolean>;
	renew(): Promise<boolean>;
	release(): Promise<void>;
}

/** Everything `runSandboxReview` needs, so tests can run it on fakes. */
export interface SandboxReviewDeps {
	backend: SandboxReviewBackend;
	store: RunStore;
	post: PostDeps;
	reentry: Reentry;
	claim: ReviewClaim;
	/** Runs the diff-only review in this invocation and reports how it ended. */
	diffOnly(): Promise<"reviewed" | "superseded">;
	/** Posts the stored check-run payload once after the review lands. A throw is logged. */
	recordCheckRun(payload: Record<string, unknown>): Promise<void>;
	/** Fetches the PR and decides admission. Throwing selects the diff-only path. */
	prepare(message: ReviewRunMessage): Promise<Preparation>;
	currentHead(): Promise<string>;
	/** Recomputes the sandbox's network policy; throttled here, never fatal. */
	refreshPolicy?(sandbox: string): Promise<void>;
	emit(event: SandboxEvent): void | Promise<void>;
	clock(): number;
	sleep(ms: number): Promise<void>;
	leaseOwner: string;
	requestStartedAtMs?: number | undefined;
	pollMs?: number;
	jobBudgetMs: number;
	headCheckEveryMs?: number;
}

class LeaseLostError extends Error {
	constructor(options?: ErrorOptions) {
		super("the run lease or review claim was lost", options);
		this.name = "LeaseLostError";
	}
}

class SandboxFailure extends Error {
	constructor(
		readonly reason: string,
		detail?: string,
	) {
		super(detail ? `${reason}: ${detail}` : reason);
		this.name = "SandboxFailure";
	}
}

interface Held {
	slot?: SlotRecord | undefined;
	job?: JobRecord | undefined;
}

interface Invocation {
	deps: SandboxReviewDeps;
	message: ReviewRunMessage;
	lease: Lease;
	held: Held;
}

const reasonOf = (error: unknown): string => {
	if (!(error instanceof Error)) return "Error";
	const { reason } = error as Error & { reason?: unknown };
	return typeof reason === "string" ? reason : error.name;
};

async function attempt(what: string, work: () => Promise<unknown>) {
	try {
		await work();
	} catch (error) {
		console.error(what, { error: reasonOf(error) });
	}
}

async function put(inv: Invocation, record: RunRecord): Promise<void> {
	try {
		await inv.deps.store.put(inv.message.runId, record, inv.lease);
	} catch (error) {
		if (error instanceof LeaseConflictError)
			throw new LeaseLostError({ cause: error });
		throw error;
	}
}

async function stopHeld(inv: Invocation): Promise<void> {
	const { backend } = inv.deps;
	const { slot, job } = inv.held;
	if (job)
		await attempt("sandbox job cancel failed", () => backend.cancelJob(job));
	if (slot)
		await attempt("sandbox slot release failed", () =>
			backend.releaseSlot(slot),
		);
}

/** After a lost lease the slot and job may belong to a successor that adopted them. Cleans up only while this invocation still holds the lease, or can take it because nobody else does. */
async function stopHeldIfAlone(inv: Invocation): Promise<void> {
	const { store } = inv.deps;
	const { runId } = inv.message;
	const releaseClaim = () =>
		attempt("review claim release failed", () => inv.deps.claim.release());
	const once = async () => {
		if (await store.renewLease(inv.lease)) {
			await stopHeld(inv);
			return releaseClaim();
		}
		const taken = await store.acquireLease(
			runId,
			inv.deps.leaseOwner,
			LEASE_TTL_MS,
		);
		if (!taken) {
			console.warn("a successor holds the run; leaving its job alone", {
				runId,
			});
			return;
		}
		try {
			await stopHeld(inv);
			await releaseClaim();
		} finally {
			await attempt("run lease release failed", () =>
				store.releaseLease(taken),
			);
		}
	};
	try {
		await once();
	} catch (error) {
		console.warn("lease check after a lost lease failed; retrying once", {
			runId,
			error,
		});
		await once();
	}
}

async function stopRun(inv: Invocation): Promise<void> {
	const { backend, store } = inv.deps;
	const { runId } = inv.message;
	if (!(await store.renewLease(inv.lease))) throw new LeaseLostError();
	if (!inv.held.slot || !inv.held.job) {
		try {
			const recovered = await backend.recoverRun(runId);
			inv.held.slot ??= recovered?.slot;
			inv.held.job ??= recovered?.job;
		} catch (error) {
			console.error("sandbox cleanup could not recover the run", {
				runId,
				error,
			});
		}
		if (!inv.held.slot && !inv.held.job)
			console.warn("sandbox cleanup found no slot or job to stop", { runId });
	}
	await stopHeld(inv);
}

async function renewHolds(inv: Invocation): Promise<void> {
	if (
		!(await inv.deps.store.renewLease(inv.lease)) ||
		!(await inv.deps.claim.renew())
	)
		throw new LeaseLostError();
}

function timeLeftMs(deps: SandboxReviewDeps): number {
	if (deps.requestStartedAtMs === undefined) return Number.POSITIVE_INFINITY;
	return (
		deps.requestStartedAtMs +
		VERCEL_FUNCTION_LIMIT_MS -
		FINISH_RESERVE_MS -
		deps.clock()
	);
}

async function withLeaseHeartbeat<T>(
	inv: Invocation,
	work: () => Promise<T>,
): Promise<T> {
	const beat = setInterval(() => {
		inv.deps.store
			.renewLease(inv.lease)
			.then((renewed) => {
				if (!renewed)
					console.warn("run lease lost during diff-only", {
						runId: inv.message.runId,
					});
			})
			.catch((error) => {
				console.warn("run lease heartbeat failed", {
					runId: inv.message.runId,
					error,
				});
			});
	}, LEASE_HEARTBEAT_MS);
	try {
		return await work();
	} finally {
		clearInterval(beat);
	}
}

async function runDiffOnly(
	inv: Invocation,
): Promise<"reviewed" | "superseded" | "queued"> {
	const { deps } = inv;
	if (timeLeftMs(deps) < DIFF_ONLY_NEED_MS) {
		if (!(await deps.reentry.diffOnly()))
			throw new Error("could not hand the run to the diff-only path");
		return "queued";
	}
	return withLeaseHeartbeat(inv, () => deps.diffOnly());
}

async function fallback(
	inv: Invocation,
	reason: string,
): Promise<SandboxReviewResult> {
	await stopRun(inv);
	await inv.deps.emit({
		type: "sandbox_fallback",
		runId: inv.message.runId,
		sandbox: inv.held.slot?.sandbox ?? "none",
		reason,
	});
	await put(inv, { state: "fallback", updatedAt: inv.deps.clock() });
	await attempt("review claim release failed", () => inv.deps.claim.release());
	return (await runDiffOnly(inv)) === "superseded" ? "superseded" : "fallback";
}

async function supersede(inv: Invocation): Promise<SandboxReviewResult> {
	await stopRun(inv);
	await put(inv, { state: "cancelled", updatedAt: inv.deps.clock() });
	await attempt("review claim release failed", () => inv.deps.claim.release());
	return "superseded";
}

type PollOutcome =
	| { kind: "done" }
	| { kind: "failed"; detail: string }
	| { kind: "moved" }
	| { kind: "timeout" };

async function pollUntilDone(
	inv: Invocation,
	job: JobRecord,
	sandbox: string,
	headSha: string,
): Promise<PollOutcome> {
	const { deps } = inv;
	const startedAt = deps.clock();
	const stopAt = Math.min(
		startedAt + deps.jobBudgetMs + JOB_GRACE_MS,
		deps.clock() + timeLeftMs(deps),
	);
	const pollMs = deps.pollMs ?? 5000;
	const headEvery = deps.headCheckEveryMs ?? HEAD_CHECK_EVERY_MS;
	let lastHeadCheck = startedAt;
	let lastRefresh = startedAt;
	while (deps.clock() < stopAt) {
		await renewHolds(inv);
		const status = await deps.backend.pollJob(job);
		await deps.emit({
			type: "job_poll",
			runId: inv.message.runId,
			sandbox,
			state: status.state,
			elapsedMs: deps.clock() - startedAt,
		});
		if (status.state === "done") return { kind: "done" };
		if (status.state === "failed")
			return {
				kind: "failed",
				detail: sanitizeLaunchText(status.error ?? "").slice(0, DETAIL_CHARS),
			};
		if (deps.clock() - lastHeadCheck >= headEvery) {
			lastHeadCheck = deps.clock();
			if ((await deps.currentHead()) !== headSha) return { kind: "moved" };
		}
		if (deps.refreshPolicy && deps.clock() - lastRefresh >= REFRESH_EVERY_MS) {
			lastRefresh = deps.clock();
			try {
				await deps.refreshPolicy(sandbox);
			} catch (error) {
				lastRefresh -= REFRESH_EVERY_MS - REFRESH_EVERY_MS / 5;
				console.error("sandbox policy refresh failed; retrying soon", {
					runId: inv.message.runId,
					sandbox,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
		await deps.sleep(Math.min(pollMs, Math.max(0, stopAt - deps.clock())));
	}
	return { kind: "timeout" };
}

function toSubmission(
	run: PreparedRun,
	message: ReviewRunMessage,
	decision: ReturnType<typeof renderSandboxDecision>,
): StoredSubmission {
	const { owner, repo, pullNumber, runId } = message;
	const { headSha, commentPrefix } = run.trusted;
	return {
		owner,
		repo,
		pullNumber,
		headSha,
		event: "COMMENT",
		body: `${decision.body}\n\n${runMarker(runId)}`,
		comments: decision.comments.map((comment) => ({
			path: comment.path,
			body: comment.body,
			line: comment.line,
			side: "RIGHT" as const,
			...(comment.start_line === undefined
				? {}
				: { start_line: comment.start_line, start_side: "RIGHT" as const }),
		})),
		checkRun: buildCheckRunPayload(
			owner,
			repo,
			headSha,
			decision,
			commentPrefix,
		),
		metadata: { ...decision.metadata },
	};
}

async function validate(
	inv: Invocation,
	sandbox: string,
	run: PreparedRun,
	bytes: Uint8Array,
) {
	const { deps, message } = inv;
	try {
		const file = parseFindingsJson(
			new TextDecoder().decode(bytes),
			DEFAULT_LIMITS,
		);
		const checked = validateFindings(file, run.trustedDiff, DEFAULT_LIMITS);
		return { checked, file };
	} catch (error) {
		if (!(error instanceof RunRejectedError)) throw error;
		const counts = error.diagnostics.counts;
		await deps.emit({
			type: "sandbox_findings_rejected",
			runId: message.runId,
			sandbox,
			reason: error.diagnostics.reason,
			rejected: counts ? Object.values(counts).reduce((a, b) => a + b, 0) : 0,
		});
		throw new SandboxFailure("findings_rejected", error.diagnostics.reason);
	}
}

function costOf(file: unknown): number | undefined {
	const parsed = FindingsFileSchema.safeParse(file);
	if (!parsed.success) return undefined;
	return sumCost(
		new Map<string, TokenUsage[]>(Object.entries(parsed.data.run.usageByModel)),
	);
}

async function runJob(
	inv: Invocation,
	run: PreparedRun,
	hasRecord: boolean,
): Promise<"stored" | "superseded"> {
	const { deps, message } = inv;
	if (!hasRecord) await put(inv, { state: "created", updatedAt: deps.clock() });
	const slot = await deps.backend.acquireSlot(run.runInput);
	inv.held.slot = slot;
	await put(inv, { state: "running", updatedAt: deps.clock() });
	const job = await deps.backend.startJob(slot, run.jobInput);
	inv.held.job = job;

	const outcome = await pollUntilDone(
		inv,
		job,
		slot.sandbox,
		run.trusted.headSha,
	);
	if (outcome.kind === "moved") return "superseded";
	if (outcome.kind === "failed")
		throw new SandboxFailure("job_failed", outcome.detail);
	if (outcome.kind === "timeout") throw new SandboxFailure("job_timeout");

	const bytes = await deps.backend.collect(job);
	const { checked, file } = await validate(inv, slot.sandbox, run, bytes);
	if (checked.rejected > 0)
		await deps.emit({
			type: "sandbox_findings_rejected",
			runId: message.runId,
			sandbox: slot.sandbox,
			rejected: checked.rejected,
		});
	const decision = renderSandboxDecision(checked.accepted, {
		...run.trusted,
		cost: costOf(file),
		validLinesByPath: run.trustedDiff.diffLines,
	});
	if ((await deps.currentHead()) !== run.trusted.headSha) return "superseded";
	await put(inv, { state: "collected", updatedAt: deps.clock() });
	await storeSubmission(
		deps.post,
		deps.store,
		inv.lease,
		message.runId,
		toSubmission(run, message, decision),
	);
	await attempt("sandbox slot release failed", () =>
		deps.backend.releaseSlot(slot),
	);
	return "stored";
}

async function postPhase(
	inv: Invocation,
	before: RunRecord["state"] | undefined,
): Promise<SandboxReviewResult> {
	const { deps, message } = inv;
	let result: PostResult;
	try {
		result = await postWithState(
			deps.post,
			deps.store,
			inv.lease,
			message.runId,
		);
	} catch (error) {
		if (error instanceof PostingError && error.kind === "rejected") {
			console.error("GitHub refused the stored review", {
				runId: message.runId,
				status: (error.cause as { status?: number } | undefined)?.status,
			});
			return "posted";
		}
		throw error;
	}
	if (result.status === "pending") {
		if (!(await deps.reentry.at(result.retryAtMs, "lookup")))
			throw new Error("could not schedule the lookup re-entry");
	}
	if (result.status === "posted" && before !== "posted") {
		const payload = (await deps.store.get(message.runId))?.submission?.checkRun;
		if (payload)
			try {
				await deps.recordCheckRun(payload);
			} catch (error) {
				console.error("check run failed", {
					runId: message.runId,
					status: (error as { status?: number }).status,
					error: error instanceof Error ? error.name : "Error",
				});
			}
	}
	if (result.status === "unresolved" || result.status === "failed")
		console.error("sandbox review run ended without a confirmed post", {
			runId: message.runId,
			status: result.status,
		});
	return "posted";
}

type PrePosting =
	| { kind: "stored" }
	| { kind: "superseded" }
	| { kind: "diff-only"; reason: string }
	| { kind: "failed"; reason: string };

async function beforePosting(
	inv: Invocation,
	record: RunRecord | null,
): Promise<PrePosting> {
	try {
		const preparation = await inv.deps.prepare(inv.message);
		if (preparation.kind !== "ready") return preparation;
		const outcome = await runJob(inv, preparation.run, record !== null);
		return { kind: outcome };
	} catch (error) {
		if (error instanceof LeaseLostError || error instanceof LeaseConflictError)
			throw error;
		console.error("sandbox run failed before posting; falling back", {
			runId: inv.message.runId,
			error,
		});
		return { kind: "failed", reason: reasonOf(error) };
	}
}

async function admitAndRun(
	inv: Invocation,
	record: RunRecord | null,
): Promise<SandboxReviewResult> {
	if (!(await inv.deps.claim.acquire())) return "superseded";
	const pre = await beforePosting(inv, record);
	if (pre.kind === "superseded") return supersede(inv);
	if (pre.kind === "diff-only")
		return fallback(inv, `not_admitted:${pre.reason}`);
	if (pre.kind === "failed") return fallback(inv, pre.reason);
	return postPhase(inv, undefined);
}

async function dispatch(
	inv: Invocation,
	record: RunRecord | null,
): Promise<SandboxReviewResult> {
	const { deps } = inv;
	if (record && POSTING_STATES.has(record.state))
		return postPhase(inv, record.state);
	if (record?.state === "collected" && record.submission) {
		await stopRun(inv);
		return postPhase(inv, record.state);
	}
	if (record?.state === "cancelled") return "superseded";
	if (record?.state === "fallback") {
		await attempt("review claim release failed", () => deps.claim.release());
		return (await runDiffOnly(inv)) === "superseded"
			? "superseded"
			: "fallback";
	}
	return admitAndRun(inv, record);
}

async function withLease(
	deps: SandboxReviewDeps,
	message: ReviewRunMessage,
	lease: Lease,
): Promise<SandboxReviewResult> {
	const inv: Invocation = { deps, message, lease, held: {} };
	try {
		return await dispatch(inv, await deps.store.get(message.runId));
	} catch (error) {
		if (
			!(error instanceof LeaseLostError || error instanceof LeaseConflictError)
		)
			throw error;
		console.warn("run lease or claim lost; stopping this invocation's job", {
			runId: message.runId,
			cause: error.cause ?? error,
		});
		await stopHeldIfAlone(inv);
		return "superseded";
	}
}

/**
 * Runs one review through a sandbox and posts it as a COMMENT. The run takes an
 * exclusive lease first: a second delivery of the same run schedules a later
 * look and returns `"superseded"`. A run that reached `posting` never falls
 * back to diff-only; its outcome is settled by `postWithState`, which on an
 * open lookup window republishes this run's message. Any earlier failure
 * cancels the job, releases the slot and runs the diff-only review (inline,
 * or as a separate queued message when too little time is left), returning
 * `"fallback"`. `"posted"` means the run ended at or after posting, whatever
 * GitHub answered. `"superseded"` means the head moved or another invocation
 * owns the run.
 */
export async function runSandboxReview(
	deps: SandboxReviewDeps,
	message: ReviewRunMessage,
): Promise<SandboxReviewResult> {
	const lease = await deps.store.acquireLease(
		message.runId,
		deps.leaseOwner,
		LEASE_TTL_MS,
	);
	if (!lease) {
		if (!(await deps.reentry.at(deps.clock() + BUSY_RETRY_MS, "busy")))
			throw new Error("could not schedule the busy re-entry");
		return "superseded";
	}
	try {
		return await withLease(deps, message, lease);
	} finally {
		await attempt("run lease release failed", () =>
			deps.store.releaseLease(lease),
		);
	}
}
