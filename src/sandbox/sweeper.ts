import { createHash, timingSafeEqual } from "node:crypto";
import { DEL_RECORD_IF_HELD, ZREM_IF_HELD } from "../feedback/kv-scripts.js";
import { type SandboxEvent, sanitizeLaunchText } from "./backend.js";
import { ProcessListTooLargeError } from "./client.js";
import { newRunId } from "./run-id.js";
import {
	CorruptSandboxRecordError,
	freshJobs,
	liveJobs,
	lockKey,
	readSbx,
	SBX_INDEX,
	type StateDeps,
	sbxKey,
	stopCurrentSession,
	sweepFailKey,
	sweepGenKey,
	TRANSITION_STALE_MS,
	tryLock,
	unlock,
	writeSbx,
} from "./sbx-state.js";

const DEFAULT_SANDBOX_TIMEOUT_MS = 20_000;
const DEFAULT_PASS_BUDGET_MS = 120_000;
const DEFAULT_MAX_PER_PASS = 50;
const DEFAULT_MAX_FAILURES = 3;
const FAILURE_TTL_SECONDS = 60 * 60;
const MAX_MESSAGE_CHARS = 200;

export interface SweepDeps extends StateDeps {
	idleMs: number;
	maxSessionAgeMs: number;
	emit?(event: SandboxEvent): void | Promise<void>;
	/** Longest one sandbox may take. A pass costs at most `passBudgetMs` plus one sandbox and one force-stop. */
	perSandboxTimeoutMs?: number;
	/** No new sandbox is started once a pass has run this long. Keep it well under the function's maxDuration. */
	passBudgetMs?: number;
	maxSandboxesPerPass?: number;
	maxConsecutiveFailures?: number;
}

export interface SweepFailure {
	sandbox: string;
	errorName: string;
	message: string;
}

export interface SweepResult {
	stopped: string[];
	failed: SweepFailure[];
}

type Outcome = "stopped" | "kept" | "blocked";

async function emitSafe(deps: SweepDeps, event: SandboxEvent) {
	try {
		await deps.emit?.(event);
	} catch (error) {
		console.error("sandbox event sink failed", {
			type: event.type,
			error: error instanceof Error ? error.name : "Error",
		});
	}
}

/** The force-stop stopped the session but lost the lock before it could clear the record. */
class ForceStopCleanupLostError extends Error {
	constructor(sandbox: string) {
		super(
			`the session of ${sandbox} was stopped but its record could not be cleared: the lock was lost`,
		);
		this.name = "ForceStopCleanupLostError";
	}
}

async function readGeneration(deps: SweepDeps, sandbox: string) {
	const stored = await deps.kv.get(sweepGenKey(sandbox));
	return stored !== null && /^(0|[1-9]\d{0,9})$/.test(stored) ? stored : "0";
}

const unindex = (deps: SweepDeps, sandbox: string, token: string) =>
	deps.kv.eval(ZREM_IF_HELD, [lockKey(sandbox), SBX_INDEX], [token, sandbox]);

/** A sandbox took longer than its budget. The work behind it may still be running. */
class SweepTimeoutError extends Error {
	constructor(ms: number) {
		super(`sweep timed out after ${ms}ms`);
		this.name = "SweepTimeoutError";
	}
}

async function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	const timeout = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			reject(new SweepTimeoutError(ms));
		}, ms);
	});
	try {
		return await Promise.race([work, timeout]);
	} finally {
		clearTimeout(timer);
	}
}

const sandboxTimeout = (deps: SweepDeps) =>
	deps.perSandboxTimeoutMs ?? DEFAULT_SANDBOX_TIMEOUT_MS;

async function sweepOne(deps: SweepDeps, sandbox: string): Promise<Outcome> {
	const { kv, clock } = deps;
	const token = newRunId();
	if (!(await tryLock(kv, sandbox, token))) return "blocked";
	try {
		const record = await readSbx(kv, sandbox);
		if (!record || record.state === "stopped") {
			await unindex(deps, sandbox, token);
			return "kept";
		}
		const now = clock();
		const transitional = record.state !== "running";
		const stuck = transitional && now - record.updatedAt > TRANSITION_STALE_MS;
		const keep = async (): Promise<Outcome> => {
			await kv.zadd(SBX_INDEX, Math.floor(now / 1000), sandbox);
			return "kept";
		};
		if (transitional && !stuck && record.state !== "draining") return keep();
		const idleSince =
			record.lastJobEnd ?? record.sessionStartedAt ?? record.updatedAt;
		const idle = now - idleSince;
		if (
			record.state !== "stopping" &&
			record.state !== "draining" &&
			idle < deps.idleMs
		)
			return keep();
		const aged =
			record.sessionStartedAt !== undefined &&
			now - record.sessionStartedAt > deps.maxSessionAgeMs;
		const live = await liveJobs(deps, sandbox, record, {
			ignoreStaleProcesses: aged,
		});
		if (live.length > 0) return keep();
		await writeSbx(kv, sandbox, token, {
			...record,
			state: "stopping",
			updatedAt: now,
		});
		await stopCurrentSession(deps.client, sandbox);
		await writeSbx(kv, sandbox, token, {
			...record,
			state: "stopped",
			updatedAt: now,
		});
		await unindex(deps, sandbox, token);
		await emitSafe(deps, { type: "sandbox_reaped", sandbox, idleMs: idle });
		return "stopped";
	} finally {
		await unlock(kv, sandbox, token);
	}
}

async function forceStop(
	deps: SweepDeps,
	sandbox: string,
	failures: number,
	generation: string,
): Promise<boolean> {
	const { kv, clock } = deps;
	const token = newRunId();
	if (!(await tryLock(kv, sandbox, token))) return false;
	let release = true;
	try {
		const now = clock();
		if ((await freshJobs(kv, sandbox, now)).length > 0) return false;
		const record = await readSbx(kv, sandbox).catch((error) => {
			if (error instanceof CorruptSandboxRecordError) return null;
			throw error;
		});
		if (
			record?.lastJobEnd !== undefined &&
			now - record.lastJobEnd < deps.idleMs
		)
			return false;
		try {
			await withTimeout(
				stopCurrentSession(deps.client, sandbox),
				sandboxTimeout(deps),
			);
		} catch (error) {
			if (error instanceof SweepTimeoutError) release = false;
			throw error;
		}
		const cleared = await kv.eval(
			DEL_RECORD_IF_HELD,
			[
				lockKey(sandbox),
				sbxKey(sandbox),
				sweepFailKey(sandbox, generation),
				SBX_INDEX,
				sweepGenKey(sandbox),
			],
			[token, sandbox],
		);
		if (cleared !== 1) {
			await emitSafe(deps, {
				type: "sandbox_force_stop_cleanup_lost",
				sandbox,
				detail: sanitizeLaunchText(
					`the session was stopped but the lock was lost before the record was cleared (script returned ${String(cleared)})`,
				),
			});
			throw new ForceStopCleanupLostError(sandbox);
		}
		await emitSafe(deps, { type: "sandbox_force_stopped", sandbox, failures });
		return true;
	} finally {
		if (release) await unlock(kv, sandbox, token);
	}
}

async function moveToBack(deps: SweepDeps, sandbox: string) {
	try {
		await deps.kv.zadd(SBX_INDEX, Math.floor(deps.clock() / 1000), sandbox);
	} catch (error) {
		console.error("could not reorder the sweep index", {
			sandbox,
			error: error instanceof Error ? error.name : "Error",
		});
	}
}

async function resetCounter(
	deps: SweepDeps,
	sandbox: string,
	generation: string,
) {
	try {
		await deps.kv.del(sweepFailKey(sandbox, generation));
	} catch (error) {
		await emitSafe(deps, {
			type: "sandbox_counter_reset_failed",
			sandbox,
			errorName: error instanceof Error ? error.name : "Error",
		});
	}
}

async function countFailure(
	deps: SweepDeps,
	sandbox: string,
	generation: string,
): Promise<boolean> {
	const failures = await deps.kv.incr(
		sweepFailKey(sandbox, generation),
		FAILURE_TTL_SECONDS,
	);
	if (failures < (deps.maxConsecutiveFailures ?? DEFAULT_MAX_FAILURES))
		return false;
	return forceStop(deps, sandbox, failures, generation);
}

async function blockedAndEligible(
	deps: SweepDeps,
	sandbox: string,
): Promise<boolean> {
	const record = await readSbx(deps.kv, sandbox).catch((error) => {
		if (error instanceof CorruptSandboxRecordError) return "corrupt" as const;
		throw error;
	});
	if (record === "corrupt") return true;
	if (!record || record.state === "stopped") return false;
	const now = deps.clock();
	const transitional = record.state !== "running";
	if (
		transitional &&
		record.state !== "draining" &&
		now - record.updatedAt <= TRANSITION_STALE_MS
	)
		return false;
	const idleSince =
		record.lastJobEnd ?? record.sessionStartedAt ?? record.updatedAt;
	if (record.state !== "draining" && now - idleSince < deps.idleMs)
		return false;
	return (await freshJobs(deps.kv, sandbox, now)).length === 0;
}

/** One reaper pass over at most `maxSandboxesPerPass` sandboxes, least recently
 * examined first (the index read is bounded and timed like a sandbox), stopping
 * early once `passBudgetMs` is spent. Stops each sandbox that has no live job
 * and has been idle past `idleMs`, re-checking under the sandbox lock, and
 * finishes a stop an earlier sweep left half done. A stale heartbeat with a
 * live process counts as a live job. A sandbox that fails or exceeds the
 * per-sandbox timeout is reported in `failed`, and so is an error while
 * checking, counting or force-stopping a sandbox whose lock was busy. Failures,
 * and passes blocked by a lock on a sandbox that is eligible to stop, are
 * counted under `sweepfail:<sandbox>`, outside the lock and the sandbox
 * record. After the limit the sandbox is force-stopped by name and its record
 * deleted, unless it has a fresh heartbeat. A listing too large to read is
 * reported but not counted. */
export async function sweep(deps: SweepDeps): Promise<SweepResult> {
	const sandboxes = await withTimeout(
		deps.kv.zrangebyscore(
			SBX_INDEX,
			"-inf",
			"+inf",
			deps.maxSandboxesPerPass ?? DEFAULT_MAX_PER_PASS,
		),
		sandboxTimeout(deps),
	);
	const stopped: string[] = [];
	const failed: SweepFailure[] = [];
	const started = deps.clock();
	const limit = sandboxTimeout(deps);
	const bestEffort = async (
		what: string,
		sandbox: string,
		work: Promise<unknown>,
	) => {
		try {
			await withTimeout(work, limit);
		} catch (error) {
			console.error(what, {
				sandbox,
				error: error instanceof Error ? error.name : "Error",
			});
		}
	};
	const errorText = (error: unknown) =>
		sanitizeLaunchText(error instanceof Error ? error.message : String(error))
			.replaceAll(/\s+/g, " ")
			.slice(0, MAX_MESSAGE_CHARS);
	const report = async (sandbox: string, error: unknown) => {
		const errorName = error instanceof Error ? error.name : "Error";
		const message = errorText(error);
		failed.push({ sandbox, errorName, message });
		await bestEffort(
			"could not emit a sweep failure",
			sandbox,
			emitSafe(deps, {
				type: "sandbox_sweep_failed",
				sandbox,
				errorName,
				message,
			}),
		);
	};
	const afterOutcome = async (
		sandbox: string,
		outcome: Outcome,
		pass: { open: boolean },
		generation: string,
	) => {
		if (outcome === "stopped") stopped.push(sandbox);
		if (outcome === "blocked") {
			await moveToBack(deps, sandbox);
			if (
				(await blockedAndEligible(deps, sandbox)) &&
				(await countFailure(deps, sandbox, generation)) &&
				pass.open
			)
				stopped.push(sandbox);
		} else await resetCounter(deps, sandbox, generation);
	};
	for (const sandbox of sandboxes) {
		if (deps.clock() - started >= (deps.passBudgetMs ?? DEFAULT_PASS_BUDGET_MS))
			break;
		let outcome: Outcome;
		let generation: string | null = null;
		try {
			generation = await withTimeout(readGeneration(deps, sandbox), limit);
			outcome = await withTimeout(sweepOne(deps, sandbox), limit);
		} catch (error) {
			await report(sandbox, error);
			await bestEffort(
				"could not reorder the sweep index",
				sandbox,
				moveToBack(deps, sandbox),
			);
			if (generation === null || error instanceof ProcessListTooLargeError)
				continue;
			const recovery = { open: true };
			try {
				await withTimeout(
					countFailure(deps, sandbox, generation).then((forced) => {
						if (forced && recovery.open) stopped.push(sandbox);
					}),
					limit,
				);
			} catch (countError) {
				recovery.open = false;
				const entry = failed.find((f) => f.sandbox === sandbox);
				if (entry)
					entry.message =
						`${entry.message.slice(0, MAX_MESSAGE_CHARS / 2)}; recovery failed: ${errorText(countError)}`.slice(
							0,
							MAX_MESSAGE_CHARS,
						);
				console.error("could not count a sweep failure", {
					sandbox,
					error: countError instanceof Error ? countError.name : "Error",
				});
			}
			continue;
		}
		const pass = { open: true };
		try {
			await withTimeout(
				afterOutcome(sandbox, outcome, pass, generation),
				limit,
			);
		} catch (error) {
			pass.open = false;
			await report(sandbox, error);
		}
	}
	return { stopped, failed };
}

const digest = (value: string) => createHash("sha256").update(value).digest();

function isAuthorized(
	authorization: string | undefined,
	secret: string | undefined,
): boolean {
	if (!secret || !authorization) return false;
	return timingSafeEqual(digest(authorization), digest(`Bearer ${secret}`));
}

/** Cron entry point. Rejects a call that lacks the cron secret (compared over
 * sha256 digests), runs one sweep, and answers 500 when any sandbox failed. */
export async function sweepRequest(opts: {
	authorization: string | undefined;
	secret: string | undefined;
	buildDeps: () => SweepDeps;
}): Promise<{ status: number; body: unknown }> {
	if (!isAuthorized(opts.authorization, opts.secret))
		return { status: 401, body: { error: "Unauthorized" } };
	try {
		const result = await sweep(opts.buildDeps());
		return { status: result.failed.length > 0 ? 500 : 200, body: result };
	} catch (error) {
		console.error("sandbox reaper: sweep failed", {
			error: error instanceof Error ? error.name : "Error",
			message: sanitizeLaunchText(
				error instanceof Error ? error.message : String(error),
			).slice(0, MAX_MESSAGE_CHARS),
		});
		return { status: 500, body: { error: "sweep failed" } };
	}
}
