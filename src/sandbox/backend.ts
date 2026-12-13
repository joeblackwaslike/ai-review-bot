import { createHash } from "node:crypto";
import { dirname } from "node:path";
import { z } from "zod";
import type { KvClient } from "../feedback/kv.js";
import { layoutFor } from "../materialize/paths.js";
import { PROVIDER_NAMES, type ProviderName } from "../providers/names.js";
import {
	type JobInput,
	JobInputSchema,
	type JobStatus,
	JobStatusSchema,
} from "../sandbox-job/protocol.js";
import {
	FileTooLargeError,
	type ProcessInfo,
	type SandboxClient,
	SessionEndedError,
	type SessionRef,
} from "./client.js";
import {
	type ActiveJob,
	type PolicyDeps,
	PolicyManager,
	stopSession,
} from "./policy.js";
import { newRunId } from "./run-id.js";
import {
	assertRepoId,
	assertRunId,
	freshJobs,
	jobDirOf,
	jobProcesses,
	jobsKey,
	keepLockAlive,
	LOCK_TTL_SECONDS,
	liveJobs,
	lockKey,
	readSbx,
	SBX_INDEX,
	type SbxRecord,
	sessionOf,
	slotKey,
	stopCurrentSession,
	TRANSITION_STALE_MS,
	tryLock,
	unlock,
	writeSbx,
} from "./sbx-state.js";
import { CountingSemaphore } from "./semaphore.js";

const SLOT_TTL_SECONDS = 24 * 60 * 60;
const ROTATE_AFTER_MS = 23 * 60 * 60_000;
const EXTEND_EVERY_MS = 60_000;
const LAUNCH_GRACE_MS = 30_000;
const POLL_STEP_MS = 250;
const MAX_STATUS_BYTES = 64 * 1024;
const MAX_FINDINGS_BYTES = 4 * 1024 * 1024;
const MAX_PID_BYTES = 32;
const MAX_LAUNCH_ERROR_BYTES = 512;
const LAUNCH_LOG_TAIL_BYTES = 2000;
const PID_FILE = /^(\d{1,10})\n?$/;
const JOB_SHAPE = /^timeout\s/;
const WRAPPER_SHAPE = /^(timeout|bash|setsid)\s/;
const SHA256_LINE = /^([0-9a-f]{64})\s/;

/** Runs under `bash -c`, with `$1` the job dir, `$2` the budget in seconds, `$3`
 * the entry script, `$4` the root and `$5` an attempt id. The flock on fd 9 is
 * inherited by the job, so the lock is free exactly when the job has ended.
 * Under the lock it deletes the previous attempt's outputs (`status.json`,
 * `findings.json`, `pid`, old `launch-error` files) and never the `cancelled`
 * marker, then publishes the pid file by atomic rename before the cancel check,
 * so a canceller either sees the pid file or the wrapper sees the cancel
 * marker. A `launched` marker written just before the job starts, together with
 * a terminal `status.json`, makes any later wrapper exit at once, because a
 * finished job is never rerun. A job that died without a terminal status is
 * rerun, and the next attempt clears the stale marker. Missing tools, or a pid file that cannot be written, leave
 * `launch-error.<attempt>` and a non-zero exit instead of running the job
 * unrecorded. */
export const LAUNCH_WRAPPER = [
	'JOBDIR="$1"; BUDGET="$2"; ENTRY="$3"; ROOT="$4"; ATTEMPT="$5"',
	'ERRFILE="$JOBDIR/launch-error"; [ -n "$ATTEMPT" ] && ERRFILE="$ERRFILE.$ATTEMPT"',
	'exec 2>>"$JOBDIR/launch.log"',
	'for tool in flock timeout node grep; do command -v "$tool" >/dev/null || { echo "$tool is missing" > "$ERRFILE"; exit 127; }; done',
	'exec 9>"$JOBDIR/lock"',
	"flock -n 9 || exit 0",
	'[ -e "$JOBDIR/launched" ] && grep -Eq \'"state": ?"(done|failed)"\' "$JOBDIR/status.json" 2>/dev/null && exit 0',
	'rm -f "$JOBDIR/status.json" "$JOBDIR/findings.json" "$JOBDIR/launched" "$JOBDIR/pid" "$JOBDIR/pid.tmp" "$JOBDIR"/launch-error "$JOBDIR"/launch-error.*',
	'echo "$$" > "$JOBDIR/pid.tmp" && mv -f "$JOBDIR/pid.tmp" "$JOBDIR/pid" || { echo "cannot write the pid file" > "$ERRFILE"; exit 126; }',
	'[ -e "$JOBDIR/cancelled" ] && exit 0',
	': > "$JOBDIR/launched" || { echo "cannot write the launched marker" > "$ERRFILE"; exit 126; }',
	'exec 2>>"$JOBDIR/job.err"',
	'exec timeout --kill-after=30s "$BUDGET"s node "$ENTRY" "$JOBDIR" "$ROOT"',
].join("\n");

/** Mirrors `resumeCleanup` in `local-backend.ts`. Arguments: the git cache, the
 * lock dir, and the jobs, tmp and run dirs, all taken from `layoutFor`. A job
 * can leave read-only directories or break the cache, so each step retries
 * after `chmod -R u+rwX` and is verified by listing the directory (some `find` builds exit 0 after a failed delete), then falls back to `rm -rf --one-file-system`; a
 * cache whose `git worktree prune` still fails is removed whole and rebuilt by
 * the next job. Directories that do not exist yet are skipped. Exits non-zero
 * only when something is still in the way afterwards. */
export const RESUME_CLEANUP = [
	'CACHE="$1"; LOCKS="$2"; JOBS="$3"; TMP="$4"; RUN="$5"; STATUS=0',
	'unlock() { chmod -R u+rwX "$1" 2>/dev/null; }',
	'empty() { out=$(ls -A "$1" 2>/dev/null) || return 1; [ -z "$out" ]; }',
	'wipe() { if [ -L "$1" ] || { [ -e "$1" ] && [ ! -d "$1" ]; }; then err=$(rm -f "$1" 2>&1 && mkdir -p "$1" 2>&1) || { echo "replace $1 failed: $err" >&2; return 1; }; return 0; fi; [ -d "$1" ] || return 0; find "$1" -mindepth 1 -delete 2>/dev/null; empty "$1" && return 0; unlock "$1"; find "$1" -mindepth 1 -delete 2>/dev/null; empty "$1" && return 0; err=$(rm -rf --one-file-system "$1"/* "$1"/.[!.]* "$1"/..?* 2>&1 || rm -rf "$1"/* "$1"/.[!.]* "$1"/..?* 2>&1); empty "$1" && return 0; echo "wipe $1 failed: $err" >&2; return 1; }',
	'if [ -L "$CACHE" ] || { [ -e "$CACHE" ] && [ ! -d "$CACHE" ]; }; then err=$(rm -f "$CACHE" 2>&1); if [ -e "$CACHE" ] || [ -L "$CACHE" ]; then echo "cache $CACHE failed: $err" >&2; STATUS=1; fi; fi',
	'if [ -d "$CACHE" ]; then',
	'  find "$CACHE" -name "*.lock" -type f -delete 2>/dev/null || { unlock "$CACHE"; find "$CACHE" -name "*.lock" -type f -delete 2>/dev/null; }',
	'  if ! git -C "$CACHE" worktree prune 2>/dev/null; then unlock "$CACHE"; err=$(rm -rf --one-file-system "$CACHE" 2>&1 || rm -rf "$CACHE" 2>&1); [ ! -e "$CACHE" ] || { echo "cache $CACHE failed: $err" >&2; STATUS=1; }; fi',
	"fi",
	'for DIR in "$LOCKS" "$JOBS" "$TMP" "$RUN"; do wipe "$DIR" || STATUS=1; done',
	'exit "$STATUS"',
].join("\n");

export interface RunInput {
	runId: string;
	providers: ProviderName[];
	repoId: number;
	owner: string;
	repo: string;
	private: boolean;
	prNumber: number;
	defaultBranch: string;
	baseSha: string;
	headSha: string;
	mergeBase: string | null;
	trust: "trusted" | "untrusted";
	trustedSha: string | null;
	excludePaths: string[];
}

export const slotSchema = z.object({
	runId: z.string(),
	repoId: z.number(),
	sandbox: z.string(),
	sessionId: z.string(),
	worktree: z.string(),
	ephemeral: z.boolean(),
	repoName: z.string().optional(),
	providers: z.array(z.enum(PROVIDER_NAMES)).optional(),
});

const seenSchema = z.object({
	pid: z.number().int(),
	pgid: z.number().int(),
	startedAt: z.string(),
});

export const jobSchema = z.object({
	runId: z.string(),
	slot: slotSchema,
	commandId: z.string().nullable(),
	pid: z.number().int().nullable(),
	startedAt: z.number(),
	seen: z.array(seenSchema).optional(),
});

/** A process observed carrying the job dir token, or sharing a group with one. A
 * pid is the same process only while its `startedAt` is unchanged. */
export type SeenProcess = z.infer<typeof seenSchema>;
export type SlotRecord = z.infer<typeof slotSchema>;
export type JobRecord = z.infer<typeof jobSchema>;

export type SandboxEvent =
	| {
			type: "sandbox_acquire";
			runId: string;
			sandbox: string;
			durationMs: number;
	  }
	| { type: "job_start"; runId: string; sandbox: string }
	| { type: "job_end"; runId: string; sandbox: string }
	| {
			type: "job_poll";
			runId: string;
			sandbox: string;
			state: "running" | "done" | "failed";
			elapsedMs: number;
	  }
	| { type: "sandbox_fallback"; runId: string; sandbox: string; reason: string }
	| {
			type: "sandbox_findings_rejected";
			runId: string;
			sandbox: string;
			reason?: string;
			rejected: number;
	  }
	| { type: "run_record_corrupt"; runId: string }
	| { type: "sandbox_policy_job_dropped"; runId: string; sandbox: string }
	| { type: "sandbox_extend_failed"; runId: string; errorName: string }
	| { type: "sandbox_reaped"; sandbox: string; idleMs: number }
	| { type: "untrusted_permit_lost"; runId: string; sandbox: string }
	| {
			type: "untrusted_discard_failed";
			runId: string;
			sandbox: string;
			errorName: string;
	  }
	| {
			type: "sandbox_cleanup_failed";
			sandbox: string;
			exitCode: number | null;
			detail: string;
	  }
	| {
			type: "sandbox_image_rotated";
			sandbox: string;
			from: string | null;
			to: string;
	  }
	| { type: "sandbox_counter_reset_failed"; sandbox: string; errorName: string }
	| { type: "sandbox_force_stopped"; sandbox: string; failures: number }
	| { type: "sandbox_force_stop_cleanup_lost"; sandbox: string; detail: string }
	| {
			type: "sandbox_sweep_failed";
			sandbox: string;
			errorName: string;
			message: string;
	  };

export interface BackendDeps {
	kv: KvClient;
	client: SandboxClient;
	clock(): number;
	sleep(ms: number): Promise<void>;
	emit?(event: SandboxEvent): void | Promise<void>;
	root: string;
	image?: string;
	sessionTimeoutMs: number;
	jobBudgetSeconds: number;
	jobEntry: string;
	policy: PolicyDeps;
	bundle?: { content(): Promise<Uint8Array> };
	waitMs?: number;
	maxAttempts?: number;
	killGraceMs?: number;
	launchWaitMs?: number;
	pidWaitMs?: number;
	/** Present only where untrusted-author runs may use a throwaway sandbox. `limit` caps how many run at once. Production wiring leaves it unset. */
	untrusted?: { limit?: number };
}

export class SandboxBusyError extends Error {
	constructor(sandbox: string, options?: ErrorOptions) {
		super(`sandbox ${sandbox} is busy`, options);
		this.name = "SandboxBusyError";
	}
}

/** The untrusted path is not enabled for this backend. */
export class UntrustedDisabledError extends Error {
	constructor() {
		super("untrusted sandbox runs are not enabled");
		this.name = "UntrustedDisabledError";
	}
}

/** Every untrusted permit is taken. The caller falls back to the diff-only review. */
export class UntrustedCapacityError extends Error {
	constructor() {
		super("no untrusted sandbox capacity");
		this.name = "UntrustedCapacityError";
	}
}

/** The run was released: no job may start for it and no heartbeat may count it. */
export class SlotReleasedError extends Error {
	constructor(runId: string) {
		super(`run ${runId} was released`);
		this.name = "SlotReleasedError";
	}
}

/** A cancel marker was found after the launch: the job never ran. */
export class JobCancelledError extends Error {
	constructor(runId: string) {
		super(`run ${runId} was cancelled before its job started`);
		this.name = "JobCancelledError";
	}
}

/** The job could not be started. The message carries the wrapper's launch log tail. */
export class LaunchError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "LaunchError";
	}
}

const storedRunSchema = z.object({
	slot: slotSchema,
	job: jobSchema.optional(),
	lastExtendedAt: z.number().optional(),
});

type StoredRun = z.infer<typeof storedRunSchema>;

const releasedKey = (runId: string) => `run-released:${runId}`;
export const sandboxNameOf = (repoId: number) => `rb-${repoId}`;
export const untrustedNameOf = (runId: string) => `ub-${runId}`;
export const UNTRUSTED_SEMAPHORE_KEY = "sem:untrusted";
const DEFAULT_UNTRUSTED_LIMIT = 10;
const PERMIT_MARGIN_MS = 60_000;
const refOf = (slot: SlotRecord): SessionRef => ({
	sandbox: slot.sandbox,
	sessionId: slot.sessionId,
});
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const MAX_LAUNCH_TEXT_CHARS = 500;
/** Text from inside the sandbox, made safe for an error message or a log line:
 * ANSI sequences and control characters removed, length capped. */
export function sanitizeLaunchText(text: string): string {
	let out = "";
	for (let i = 0; i < text.length && out.length < MAX_LAUNCH_TEXT_CHARS; i++) {
		const code = text.charCodeAt(i);
		if (code === 0x1b) {
			if (text[i + 1] === "[") {
				i += 2;
				while (
					i < text.length &&
					!(text.charCodeAt(i) >= 0x40 && text.charCodeAt(i) <= 0x7e)
				)
					i++;
			} else i += 1;
			continue;
		}
		const keep =
			code === 9 || code === 10 || (code >= 32 && code < 127) || code > 159;
		if (keep) out += text[i];
	}
	return out;
}
const sha256 = (bytes: Uint8Array) =>
	createHash("sha256").update(bytes).digest("hex");

/** Backend over Vercel Sandbox with its state in Redis. Every method is safe to
 * re-enter with the same run id after a crash at any point. */
export class SandboxBackend {
	private readonly policy: PolicyManager;
	private readonly untrustedPermits: CountingSemaphore;

	constructor(private readonly deps: BackendDeps) {
		this.policy = new PolicyManager(deps.policy, deps.client, deps.clock);
		this.untrustedPermits = new CountingSemaphore(deps.kv, {
			key: UNTRUSTED_SEMAPHORE_KEY,
			limit: deps.untrusted?.limit ?? DEFAULT_UNTRUSTED_LIMIT,
			ttlMs:
				deps.sessionTimeoutMs + deps.jobBudgetSeconds * 1000 + PERMIT_MARGIN_MS,
			clock: deps.clock,
		});
	}

	private get waitMs() {
		return this.deps.waitMs ?? 2000;
	}

	private async emit(event: SandboxEvent) {
		try {
			await this.deps.emit?.(event);
		} catch (error) {
			console.error("sandbox event sink failed", {
				type: event.type,
				error: error instanceof Error ? error.name : "Error",
			});
		}
	}

	private async loadRun(runId: string): Promise<StoredRun | null> {
		const raw = await this.deps.kv.get(slotKey(runId));
		if (raw === null) return null;
		try {
			const parsed = storedRunSchema.safeParse(JSON.parse(raw));
			if (parsed.success) return parsed.data;
		} catch {
			await this.emit({ type: "run_record_corrupt", runId });
			return null;
		}
		await this.emit({ type: "run_record_corrupt", runId });
		return null;
	}

	private saveRun(run: StoredRun) {
		return this.deps.kv.set(
			slotKey(run.slot.runId),
			JSON.stringify(run),
			SLOT_TTL_SECONDS,
		);
	}

	/** Runs `work` while holding the sandbox lock, retrying until it returns non-null. */
	async withSandboxLock<T>(
		sandbox: string,
		work: (token: string) => Promise<T | null>,
	): Promise<T> {
		const attempts = this.deps.maxAttempts ?? 30;
		for (let attempt = 0; attempt < attempts; attempt++) {
			const token = newRunId();
			if (await tryLock(this.deps.kv, sandbox, token)) {
				const stopBeat = keepLockAlive(this.deps.kv, sandbox, token);
				try {
					const result = await work(token);
					if (result !== null) return result;
				} finally {
					stopBeat();
					await unlock(this.deps.kv, sandbox, token);
				}
			}
			await this.deps.sleep(this.waitMs);
		}
		throw new SandboxBusyError(sandbox);
	}

	private stopQuietly(ref: SessionRef) {
		return stopSession(
			this.deps.client,
			ref,
			"could not stop a session after a failed start",
		);
	}

	private async resumeAndClean(
		sandbox: string,
		repoId: number,
		holdsLock: () => Promise<boolean>,
	): Promise<{ sessionId: string; created: boolean }> {
		const { client, root } = this.deps;
		const layout = layoutFor(root);
		const before = await client.currentSession(sandbox);
		const info = await client.getOrCreate(sandbox, {
			timeoutMs: this.deps.sessionTimeoutMs,
			networkPolicy: "deny-all",
			...(this.deps.image === undefined ? {} : { image: this.deps.image }),
		});
		const ref = { sandbox, sessionId: info.sessionId };
		const shared =
			before?.status === "running" && before.sessionId === info.sessionId;
		try {
			const denyAll = () =>
				this.policy.apply(ref, [], {
					guard: this.lockGuard(sandbox, holdsLock),
				});
			if (!shared && before !== null) await denyAll();
			const running = await client.listCommands(ref);
			const live =
				jobsRunning(running, layout.jobsDir) ||
				(shared &&
					(await freshJobs(this.deps.kv, sandbox, this.deps.clock())).length >
						0);
			if (shared && !live) {
				try {
					await denyAll();
				} catch (error) {
					if (!(error instanceof SandboxBusyError))
						await this.policy.failClosed(ref, holdsLock);
					throw error;
				}
			}
			if (live) return { sessionId: info.sessionId, created: !shared };
			if (!(await holdsLock()))
				throw new SandboxBusyError(sandbox, {
					cause: new Error("the admission lock was lost before cleanup"),
				});
			const cleaned = await client.run(ref, {
				cmd: "bash",
				args: [
					"-c",
					RESUME_CLEANUP,
					"--",
					layout.cacheDir(repoId),
					layout.lockDir,
					layout.jobsDir,
					layout.tmpDir,
					layout.runDir,
				],
			});
			if (cleaned.exitCode !== 0)
				await this.emit({
					type: "sandbox_cleanup_failed",
					sandbox,
					exitCode: cleaned.exitCode,
					detail: sanitizeLaunchText(cleaned.stderr),
				});
		} catch (error) {
			if (shared) throw new SandboxBusyError(sandbox, { cause: error });
			if (await holdsLock()) await this.stopQuietly(ref);
			throw error;
		}
		return { sessionId: info.sessionId, created: !shared };
	}

	private async startSession(
		input: RunInput,
		sandbox: string,
		now: number,
		record: SbxRecord,
		write: (next: SbxRecord) => Promise<void>,
		holdsLock: () => Promise<boolean>,
	): Promise<{ record: SbxRecord; created: boolean }> {
		await write({ ...record, state: "starting", updatedAt: now });
		let started: { sessionId: string; created: boolean };
		let base = record;
		let removedFrom: string | null | undefined;
		try {
			({ record: base, removedFrom } = await this.rotateStaleImage(
				sandbox,
				record,
				holdsLock,
			));
			started = await this.resumeAndClean(sandbox, input.repoId, holdsLock);
		} catch (error) {
			try {
				await write(
					error instanceof SandboxBusyError
						? base
						: { ...base, state: "stopped", updatedAt: now },
				);
			} catch (writeError) {
				if (error instanceof Error && error.cause === undefined)
					error.cause = writeError;
			}
			throw error;
		}
		if (removedFrom !== undefined && base.image !== undefined)
			await this.emit({
				type: "sandbox_image_rotated",
				sandbox,
				from: removedFrom,
				to: base.image,
			});
		return {
			created: started.created,
			record: {
				...base,
				state: "running",
				sessionId: started.sessionId,
				sessionStartedAt: now,
				updatedAt: now,
				lastJobEnd: now,
			},
		};
	}

	/** A persistent sandbox keeps the image it was created from, so one built from
	 * an older `RUNNER_IMAGE` is deleted here and the resume that follows builds it
	 * again. Only a sandbox whose session has ended is deleted: the record can lag
	 * behind a session that still runs jobs, and `resumeAndClean` decides about
	 * those. The returned record carries the image the sandbox will have, so a
	 * failed admission does not leave a record that triggers another rebuild.
	 * `removedFrom` is set only when a sandbox was deleted. */
	private async rotateStaleImage(
		sandbox: string,
		record: SbxRecord,
		holdsLock: () => Promise<boolean>,
	): Promise<{ record: SbxRecord; removedFrom?: string | null }> {
		const { image, client } = this.deps;
		if (image === undefined || record.image === image) return { record };
		const current = await client.currentSession(sandbox);
		if (current === null) return { record: { ...record, image } };
		if (current.status !== "ended") return { record };
		if (!(await holdsLock()))
			throw new SandboxBusyError(sandbox, {
				cause: new Error(
					"the admission lock was lost before the image rotation",
				),
			});
		await client.remove(sandbox);
		return {
			record: { ...record, image },
			removedFrom: record.image ?? null,
		};
	}

	/** Undoes a failed admission. The session is stopped and the sandbox record
	 * restored only while the lock token is still held; after a lost lock another
	 * admission may own both, so they are left alone and the error surfaces. */
	private async rollbackAdmission(
		sandbox: string,
		runId: string,
		before: SbxRecord,
		started: SbxRecord,
		{
			created,
			now,
			write,
			holdsLock,
			saved,
		}: {
			created: boolean;
			now: number;
			write: (next: SbxRecord) => Promise<void>;
			holdsLock: () => Promise<boolean>;
			saved: boolean;
		},
	) {
		try {
			await this.deps.kv.zrem(jobsKey(sandbox), runId);
			if (!(await holdsLock())) return;
			if (saved) await this.deps.kv.del(slotKey(runId));
			if (before.state === "running" || !created) {
				const { error } = await this.narrow(
					sandbox,
					before.state === "running" ? before : started,
					holdsLock,
				);
				if (error !== undefined)
					console.error(
						"could not narrow the policy after a failed admission",
						{
							error: error instanceof Error ? error.name : "Error",
						},
					);
				if (before.state === "running") return;
			}
			if (created && started.sessionId !== undefined)
				await this.stopQuietly({ sandbox, sessionId: started.sessionId });
			await write(
				created ? { ...before, state: "stopped", updatedAt: now } : before,
			);
		} catch (error) {
			console.error("could not roll back a failed admission", {
				error: error instanceof Error ? error.name : "Error",
			});
		}
	}

	private async activeJobs(
		sandbox: string,
		record: SbxRecord,
		extra?: ActiveJob,
	): Promise<ActiveJob[]> {
		const jobs = new Map<string, ActiveJob>();
		if (extra) jobs.set(extra.runId, extra);
		for (const runId of await liveJobs(this.deps, sandbox, record)) {
			if (jobs.has(runId)) continue;
			const slot = (await this.loadRun(runId))?.slot;
			if (slot?.repoName === undefined) {
				await this.emit({ type: "sandbox_policy_job_dropped", runId, sandbox });
				continue;
			}
			jobs.set(runId, {
				runId,
				repoName: slot.repoName,
				providers: slot.providers ?? [],
			});
		}
		return [...jobs.values()];
	}

	/** Writes the record after a narrowing. A write that fails because the lock expired is
	 * logged and dropped: the new owner recomputes, and the caller's bookkeeping must go on. */
	private async writeAfterNarrow(
		sandbox: string,
		token: string,
		record: SbxRecord,
	) {
		try {
			await writeSbx(this.deps.kv, sandbox, token, record);
		} catch (error) {
			if (await this.holdsLockWith(sandbox, token)()) throw error;
			console.error("the lock was lost before the sandbox record was written", {
				sandbox,
			});
		}
	}

	private lockGuard(sandbox: string, holdsLock: () => Promise<boolean>) {
		return async () => {
			if (!(await holdsLock()))
				throw new SandboxBusyError(sandbox, {
					cause: new Error("the lock was lost before the policy update"),
				});
		};
	}

	private holdsLockWith(sandbox: string, token: string) {
		return async () => (await this.deps.kv.get(lockKey(sandbox))) === token;
	}

	private async withPolicy(
		sandbox: string,
		record: SbxRecord,
		holdsLock: () => Promise<boolean>,
		options: { extra?: ActiveJob; narrow?: boolean } = {},
	): Promise<SbxRecord> {
		if (record.state !== "running" && record.state !== "draining")
			return record;
		const mintedAt = await this.policy.apply(
			{ sandbox, sessionId: sessionOf(record) },
			await this.activeJobs(sandbox, record, options.extra),
			{
				guard: this.lockGuard(sandbox, holdsLock),
				...(options.narrow ? { narrow: true } : {}),
			},
		);
		const { tokenMintedAt: _previous, ...rest } = record;
		return mintedAt === undefined ? rest : { ...rest, tokenMintedAt: mintedAt };
	}

	/** Recomputes the policy after a job left. When that fails, ended jobs must not keep their
	 * credentials: the sandbox is taken to deny-all, or its session is stopped when that also
	 * fails. The error is returned for the caller to raise once its bookkeeping is done. */
	private async narrow(
		sandbox: string,
		record: SbxRecord,
		holdsLock: () => Promise<boolean>,
	): Promise<{ record: SbxRecord; error?: unknown }> {
		try {
			return {
				record: await this.withPolicy(sandbox, record, holdsLock, {
					narrow: true,
				}),
			};
		} catch (error) {
			if (error instanceof SessionEndedError) return { record };
			if (!(error instanceof SandboxBusyError))
				await this.policy.failClosed(
					{ sandbox, sessionId: sessionOf(record) },
					holdsLock,
				);
			return { record, error };
		}
	}

	/** Recomputes the sandbox's policy from its live jobs and records when the token was minted.
	 * The caller holds the sandbox lock through `token`. */
	async syncPolicy(sandbox: string, token: string): Promise<void> {
		const record = await readSbx(this.deps.kv, sandbox);
		if (!record) return;
		try {
			await writeSbx(
				this.deps.kv,
				sandbox,
				token,
				await this.withPolicy(
					sandbox,
					record,
					this.holdsLockWith(sandbox, token),
				),
			);
		} catch (error) {
			if (!(error instanceof SessionEndedError)) throw error;
		}
	}

	/** Admission under the sandbox lock. Null means "wait and retry". */
	private async admit(
		input: RunInput,
		sandbox: string,
		token: string,
	): Promise<SlotRecord | null> {
		const { kv, client, clock, root } = this.deps;
		const earlier = await this.loadRun(input.runId);
		if (earlier && (await this.sessionIsLive(earlier.slot)))
			return earlier.slot;

		const now = clock();
		const seconds = Math.floor(now / 1000);
		await kv.zadd(SBX_INDEX, seconds, sandbox);
		let record: SbxRecord = (await readSbx(kv, sandbox)) ?? {
			state: "stopped",
			updatedAt: now,
		};
		const write = (next: SbxRecord) => writeSbx(kv, sandbox, token, next);
		const holdsLock = this.holdsLockWith(sandbox, token);

		if (
			record.state === "starting" ||
			record.state === "stopping" ||
			record.state === "maintenance"
		) {
			if (now - record.updatedAt <= TRANSITION_STALE_MS) return null;
			record = { ...record, state: "stopped", updatedAt: now };
		}

		if (record.state === "running" || record.state === "draining") {
			const current = await client.currentSession(sandbox);
			const sameSession =
				current?.status === "running" && current.sessionId === record.sessionId;
			if (!sameSession) {
				record = { ...record, state: "stopped", updatedAt: now };
			} else {
				const due = now - (record.sessionStartedAt ?? now) >= ROTATE_AFTER_MS;
				if (record.state === "draining" || due) {
					const live = await liveJobs(this.deps, sandbox, record);
					if (live.length > 0) {
						if (record.state !== "draining")
							await write({ ...record, state: "draining", updatedAt: now });
						return null;
					}
					await stopCurrentSession(client, sandbox);
					record = { ...record, state: "stopped", updatedAt: now };
				}
			}
		}

		let before = record;
		let created = false;
		if (record.state === "running") record = { ...record, lastJobEnd: now };
		else {
			const started = await this.startSession(
				input,
				sandbox,
				now,
				record,
				write,
				holdsLock,
			);
			record = started.record;
			created = started.created;
			if (record.image !== undefined)
				before = { ...before, image: record.image };
		}
		const slot: SlotRecord = {
			runId: input.runId,
			repoId: input.repoId,
			sandbox,
			sessionId: sessionOf(record),
			worktree: `${root}/wt/${input.repoId}`,
			ephemeral: false,
			repoName: input.repo,
			providers: input.providers,
		};
		let saved = false;
		try {
			await kv.zadd(jobsKey(sandbox), seconds, input.runId);
			record = await this.withPolicy(sandbox, record, holdsLock, {
				extra: {
					runId: input.runId,
					repoName: input.repo,
					providers: input.providers,
				},
			});
			await write(record);
			await this.saveRun({ slot });
			saved = true;
			await this.assertNotReleased(input.runId);
		} catch (error) {
			await this.rollbackAdmission(sandbox, input.runId, before, record, {
				created,
				now,
				write,
				holdsLock,
				saved,
			});
			throw error;
		}
		return slot;
	}

	/** The slot and job a run left in Redis, or null when there is none or it cannot
	 * be read. A retry uses it to cancel and release a run it will not resume. */
	async recoverRun(
		runId: string,
	): Promise<{ slot: SlotRecord; job?: JobRecord } | null> {
		assertRunId(runId);
		const run = await this.loadRun(runId);
		return run ? { slot: run.slot, ...(run.job && { job: run.job }) } : null;
	}

	/** Admits the run to its repo's sandbox, creating or resuming it. Returns the
	 * existing slot when the run already has one. */
	async acquireSlot(input: RunInput): Promise<SlotRecord> {
		assertRunId(input.runId);
		assertRepoId(input.repoId);
		if (input.trust !== "trusted")
			throw new Error("untrusted runs do not use a persistent sandbox slot");
		await this.assertNotReleased(input.runId);
		const existing = await this.loadRun(input.runId);
		if (existing && (await this.sessionIsLive(existing.slot)))
			return existing.slot;
		const sandbox = sandboxNameOf(input.repoId);
		const started = this.deps.clock();
		const slot = await this.withSandboxLock(sandbox, (token) =>
			this.admit(input, sandbox, token),
		);
		await this.emit({
			type: "sandbox_acquire",
			runId: input.runId,
			sandbox,
			durationMs: this.deps.clock() - started,
		});
		return slot;
	}

	/** Admits an untrusted run to its own throwaway sandbox, forked from the repo's
	 * latest snapshot with no network, never the repo's persistent one. A permit from
	 * the `sem:untrusted` semaphore bounds how many exist; when none is free it throws
	 * UntrustedCapacityError. Returns the existing slot when the run already has one.
	 * Throws UntrustedDisabledError unless the backend was given `untrusted`.
	 * Single executor: callers of one run id must be serialized by the run lease,
	 * because a second concurrent caller discards the sandbox the first one made.
	 * Nothing wires this path into the lease yet. */
	async acquireUntrustedSlot(input: RunInput): Promise<SlotRecord> {
		assertRunId(input.runId);
		assertRepoId(input.repoId);
		if (input.trust !== "untrusted")
			throw new Error("acquireUntrustedSlot serves untrusted runs only");
		if (!this.deps.untrusted) throw new UntrustedDisabledError();
		await this.assertNotReleased(input.runId);
		const existing = await this.loadRun(input.runId);
		if (existing) {
			if (!existing.slot.ephemeral)
				throw new Error("run already holds a persistent sandbox slot");
			if (await this.sessionIsLive(existing.slot)) {
				const refreshed = await this.refreshPermit(
					input.runId,
					existing.slot.sandbox,
				);
				if (refreshed === "full") {
					await this.discardByName(existing.slot.sandbox, input.runId);
					throw new UntrustedCapacityError();
				}
				return existing.slot;
			}
			throw new SessionEndedError(refOf(existing.slot));
		}
		const { client, clock, root, image, sessionTimeoutMs } = this.deps;
		const name = untrustedNameOf(input.runId);
		const permit = await this.untrustedPermits.acquire(input.runId);
		if (permit === "full") throw new UntrustedCapacityError();
		await this.discardByName(name, input.runId);
		const started = clock();
		try {
			const info = await client.forkFrom(sandboxNameOf(input.repoId), name, {
				timeoutMs: sessionTimeoutMs,
				networkPolicy: "deny-all",
				...(image === undefined ? {} : { image }),
			});
			await this.cleanForkedFilesystem(info, input.repoId);
			const slot: SlotRecord = {
				runId: input.runId,
				repoId: input.repoId,
				sandbox: info.sandbox,
				sessionId: info.sessionId,
				worktree: `${root}/wt/${input.repoId}`,
				ephemeral: true,
				repoName: input.repo,
				providers: input.providers,
			};
			await this.saveRun({ slot });
			await this.assertNotReleased(input.runId);
			await this.emit({
				type: "sandbox_acquire",
				runId: input.runId,
				sandbox: slot.sandbox,
				durationMs: clock() - started,
			});
			return slot;
		} catch (error) {
			await this.discardByName(name, input.runId, error);
			for (const cleanup of [
				() => this.deps.kv.del(slotKey(input.runId)),
				() => this.untrustedPermits.release(input.runId),
			])
				try {
					await cleanup();
				} catch (cleanupError) {
					console.error("untrusted admission cleanup failed", {
						runId: input.runId,
						error: cleanupError instanceof Error ? cleanupError.name : "Error",
					});
					if (error instanceof Error && error.cause === undefined)
						error.cause = cleanupError;
				}
			throw error;
		}
	}

	/** Refreshes the run's permit. Anything but "held" means it had lapsed, which is reported. */
	private async refreshPermit(runId: string, sandbox: string) {
		const result = await this.untrustedPermits.acquire(runId);
		if (result !== "held")
			await this.emit({ type: "untrusted_permit_lost", runId, sandbox });
		return result;
	}

	private async cleanForkedFilesystem(ref: SessionRef, repoId: number) {
		const layout = layoutFor(this.deps.root);
		const cleaned = await this.deps.client.run(ref, {
			cmd: "bash",
			args: [
				"-c",
				RESUME_CLEANUP,
				"--",
				layout.cacheDir(repoId),
				layout.lockDir,
				layout.jobsDir,
				layout.tmpDir,
				layout.runDir,
			],
		});
		if (cleaned.exitCode !== 0)
			throw new LaunchError(
				`forked sandbox cleanup exited with ${cleaned.exitCode}: ${sanitizeLaunchText(cleaned.stderr)}`,
			);
	}

	/** Stops whatever live sandbox holds `name`. When it cannot, the discard failure is
	 * reported and thrown (or attached to `cause` when an earlier error is being
	 * rethrown), so the caller keeps its permit and the cap still counts the sandbox. */
	private async discardByName(name: string, runId: string, cause?: unknown) {
		try {
			const info = await this.deps.client.currentSession(name);
			if (info && info.status !== "ended") await this.discard(info);
		} catch (error) {
			await this.emit({
				type: "untrusted_discard_failed",
				runId,
				sandbox: name,
				errorName: error instanceof Error ? error.name : "Error",
			});
			if (cause instanceof Error && cause.cause === undefined)
				cause.cause = error;
			throw cause ?? error;
		}
	}

	/** Stops a sandbox for good. A session that is already gone counts as discarded. */
	private async discard(ref: SessionRef) {
		try {
			await this.deps.client.stop(ref);
		} catch (error) {
			if (!(error instanceof SessionEndedError)) throw error;
		}
	}

	private async releaseUntrusted(slot: SlotRecord) {
		const { kv } = this.deps;
		await kv.set(releasedKey(slot.runId), "1", SLOT_TTL_SECONDS);
		await this.discard(refOf(slot));
		await this.untrustedPermits.release(slot.runId);
		await kv.del(slotKey(slot.runId));
		await this.emit({
			type: "job_end",
			runId: slot.runId,
			sandbox: slot.sandbox,
		});
	}

	private async sessionIsLive(slot: SlotRecord) {
		const current = await this.deps.client.currentSession(slot.sandbox);
		return (
			current?.status === "running" && current.sessionId === slot.sessionId
		);
	}

	private async isReleased(runId: string) {
		return (await this.deps.kv.get(releasedKey(runId))) !== null;
	}

	private async assertNotReleased(runId: string) {
		if (await this.isReleased(runId)) throw new SlotReleasedError(runId);
	}

	private async readPid(ref: SessionRef, jobDir: string) {
		let bytes: Uint8Array | null;
		try {
			bytes = await this.deps.client.readFile(
				ref,
				`${jobDir}/pid`,
				MAX_PID_BYTES,
			);
		} catch (error) {
			if (error instanceof FileTooLargeError) return null;
			throw error;
		}
		if (bytes === null) return null;
		const match = PID_FILE.exec(decode(bytes));
		return match ? Number(match[1]) : null;
	}

	private async runChecked(
		ref: SessionRef,
		cmd: string,
		args: string[],
		what: string,
	) {
		const result = await this.deps.client.run(ref, { cmd, args });
		if (result.exitCode !== 0)
			throw new LaunchError(
				`${what} exited with ${result.exitCode}: ${sanitizeLaunchText(result.stderr)}`,
			);
		return result;
	}

	/** Installs the job bundle when the file on the sandbox is missing or its
	 * sha256 differs. The check detects a stale or corrupt bundle; it is not a
	 * boundary against a hostile job that rewrites the file while another job
	 * runs. */
	private async ensureBundle(ref: SessionRef) {
		const { bundle, client, jobEntry } = this.deps;
		if (!bundle) return;
		const content = await bundle.content();
		const present = await client.run(ref, {
			cmd: "sha256sum",
			args: [jobEntry],
		});
		const actual =
			present.exitCode === 0
				? SHA256_LINE.exec(present.stdout)?.[1]
				: undefined;
		if (actual === sha256(content)) return;
		const staged = `${jobEntry}.${newRunId()}.tmp`;
		await this.runChecked(
			ref,
			"mkdir",
			["-p", dirname(jobEntry)],
			"mkdir for the job bundle",
		);
		await client.writeFiles(ref, [{ path: staged, content }]);
		await this.runChecked(
			ref,
			"mv",
			["-f", staged, jobEntry],
			"bundle install",
		);
	}

	private async readLaunchError(ref: SessionRef, path: string) {
		try {
			const bytes = await this.deps.client.readFile(
				ref,
				path,
				MAX_LAUNCH_ERROR_BYTES,
			);
			return bytes === null ? null : sanitizeLaunchText(decode(bytes));
		} catch (error) {
			if (error instanceof FileTooLargeError) return null;
			throw error;
		}
	}

	/** The job's wrapper pid and every process group seen carrying the job dir
	 * token. The pid file is job-writable, so its value is only accepted when a
	 * listed wrapper-shaped process carrying the token has that pid. With no file
	 * value, a single such process is accepted. Otherwise the listing is retried
	 * for `pidWaitMs` (a launch may not be visible yet) and the pid stays unknown,
	 * never a competing duplicate wrapper. */
	private async inspectJob(
		ref: SessionRef,
		jobDir: string,
		filePid: number | null,
		wait: boolean,
	): Promise<{ pid: number | null; seen: SeenProcess[] }> {
		const { client, clock, sleep } = this.deps;
		const deadline = clock() + (this.deps.pidWaitMs ?? 1000);
		for (;;) {
			const listing = await client.listCommands(ref);
			const seen = jobMembers(listing, jobDir).map(toSeen);
			const wrappers = jobProcesses(listing, jobDir).filter((p) =>
				WRAPPER_SHAPE.test(p.args),
			);
			const match =
				filePid === null
					? wrappers.length === 1
						? wrappers[0]
						: undefined
					: wrappers.find((p) => p.pid === filePid);
			if (match) return { pid: match.pid, seen };
			if (!wait || clock() >= deadline) return { pid: null, seen };
			await sleep(POLL_STEP_MS);
		}
	}

	private async hasTerminalStatus(ref: SessionRef, jobDir: string) {
		let raw: Uint8Array | null;
		try {
			raw = await this.deps.client.readFile(
				ref,
				`${jobDir}/status.json`,
				MAX_STATUS_BYTES,
			);
		} catch (error) {
			if (error instanceof FileTooLargeError) return false;
			throw error;
		}
		if (raw === null) return false;
		let json: unknown;
		try {
			json = JSON.parse(decode(raw));
		} catch {
			return false;
		}
		const parsed = JobStatusSchema.safeParse(json);
		return parsed.success && parsed.data.state !== "running";
	}

	private async awaitLaunch(
		ref: SessionRef,
		jobDir: string,
		commandId: string,
		attempt: string,
		staleFilePid: number | null,
	) {
		const { client, clock, sleep } = this.deps;
		const waitMs = this.deps.launchWaitMs ?? 10_000;
		const deadline = clock() + waitMs;
		const errorPath = `${jobDir}/launch-error.${attempt}`;
		for (;;) {
			const launchError = await this.readLaunchError(ref, errorPath);
			if (launchError !== null)
				throw new LaunchError(`launch failed: ${launchError}`);
			const filePid = await this.readPid(ref, jobDir);
			if (filePid !== null && filePid !== staleFilePid) return;
			const launched = jobProcesses(await client.listCommands(ref), jobDir);
			if (launched.some((process) => JOB_SHAPE.test(process.args))) return;
			const result = await client.commandResult(ref, commandId);
			if (result.exitCode !== null && result.exitCode !== 0) {
				const late = await this.readLaunchError(ref, errorPath);
				throw new LaunchError(
					late !== null
						? `launch failed: ${late}`
						: `the launch command exited with ${result.exitCode}: ${sanitizeLaunchText(result.stderr)}`,
				);
			}
			if (clock() >= deadline) break;
			await sleep(POLL_STEP_MS);
		}
		const log = await client.run(ref, {
			cmd: "tail",
			args: ["-c", String(LAUNCH_LOG_TAIL_BYTES), `${jobDir}/launch.log`],
		});
		throw new LaunchError(
			`job did not start within ${waitMs}ms; launch log (tail exit ${log.exitCode}): ${sanitizeLaunchText(log.stdout)}`,
		);
	}

	private async cancelMarked(ref: SessionRef, jobDir: string) {
		const result = await this.deps.client.run(ref, {
			cmd: "test",
			args: ["-e", `${jobDir}/cancelled`],
		});
		return result.exitCode === 0;
	}

	/** Writes `input.json` and launches the job detached. Adopts a job whose pid
	 * file names a process and never relaunches one that already ran. Relaunches
	 * when the pid file is absent or unparseable (the wrapper's flock makes a
	 * racing duplicate exit at once), resetting `startedAt`, and throws a
	 * LaunchError with the launch log when no pid file or job process appears,
	 * or at once with the launch command's stderr when it exits non-zero. Throws
	 * SlotReleasedError for a released run and JobCancelledError when a cancel
	 * marker is found after the launch. The recorded pid is the listed wrapper
	 * the pid file names, else null. */
	async startJob(slot: SlotRecord, input: JobInput): Promise<JobRecord> {
		assertRunId(slot.runId);
		const parsed = JobInputSchema.parse(input);
		if (parsed.runId !== slot.runId) throw new Error("run id mismatch");
		if (parsed.repo.id !== slot.repoId) throw new Error("repo id mismatch");
		await this.assertNotReleased(slot.runId);
		const { client, root, clock } = this.deps;
		const ref = refOf(slot);
		const jobDir = jobDirOf(root, slot.runId);
		const run = (await this.loadRun(slot.runId)) ?? { slot };
		const filePid = await this.readPid(ref, jobDir);
		if (filePid !== null) {
			const seen = await this.inspectJob(ref, jobDir, filePid, false);
			if (seen.pid !== null || (await this.hasTerminalStatus(ref, jobDir))) {
				const job: JobRecord = {
					...(run.job ?? {
						runId: slot.runId,
						slot,
						commandId: null,
						startedAt: clock(),
					}),
					pid: seen.pid ?? run.job?.pid ?? null,
					seen: mergeSeen(run.job?.seen, seen.seen),
				};
				await this.saveRun({ ...run, job });
				return job;
			}
		}
		await this.ensureBundle(ref);
		await this.runChecked(
			ref,
			"mkdir",
			["-p", jobDir],
			"mkdir for the job dir",
		);
		await client.writeFiles(ref, [
			{ path: `${jobDir}/input.json`, content: JSON.stringify(parsed) },
		]);
		await this.runChecked(
			ref,
			"test",
			["-s", `${jobDir}/input.json`],
			"input.json check",
		);
		const attempt = newRunId();
		const launched = await client.run(ref, {
			cmd: "setsid",
			args: [
				"bash",
				"-c",
				LAUNCH_WRAPPER,
				"--",
				jobDir,
				String(this.deps.jobBudgetSeconds),
				this.deps.jobEntry,
				root,
				attempt,
			],
			detached: true,
		});
		await this.awaitLaunch(ref, jobDir, launched.commandId, attempt, filePid);
		if (await this.cancelMarked(ref, jobDir))
			throw new JobCancelledError(slot.runId);
		const seen = await this.inspectJob(
			ref,
			jobDir,
			await this.readPid(ref, jobDir),
			true,
		);
		const earlier = run.job?.pid ?? null;
		const job: JobRecord = {
			runId: slot.runId,
			slot,
			commandId: launched.commandId,
			pid:
				seen.pid ??
				(earlier === null
					? null
					: (await this.inspectJob(ref, jobDir, earlier, false)).pid),
			startedAt: clock(),
			seen: mergeSeen(run.job?.seen, seen.seen),
		};
		if (await this.isReleased(slot.runId)) {
			await this.cancelJob(job);
			throw new SlotReleasedError(slot.runId);
		}
		await this.saveRun({ ...run, job });
		await this.emit({
			type: "job_start",
			runId: slot.runId,
			sandbox: slot.sandbox,
		});
		return job;
	}

	private async heartbeat(job: JobRecord, members: SeenProcess[]) {
		const { kv, client, clock } = this.deps;
		const now = clock();
		if (await this.isReleased(job.runId)) return;
		if (job.slot.ephemeral)
			await this.refreshPermit(job.runId, job.slot.sandbox);
		else
			await kv.zadd(
				jobsKey(job.slot.sandbox),
				Math.floor(now / 1000),
				job.runId,
			);
		if (await this.isReleased(job.runId)) {
			if (job.slot.ephemeral) await this.untrustedPermits.release(job.runId);
			else await kv.zrem(jobsKey(job.slot.sandbox), job.runId);
			return;
		}
		const before = await this.loadRun(job.runId);
		let extended = false;
		if (now - (before?.lastExtendedAt ?? 0) >= EXTEND_EVERY_MS) {
			try {
				await client.extendTimeout(refOf(job.slot), EXTEND_EVERY_MS);
				extended = true;
			} catch (error) {
				await this.emit({
					type: "sandbox_extend_failed",
					runId: job.runId,
					errorName: error instanceof Error ? error.name : "Error",
				});
			}
		}
		const fresh = await this.loadRun(job.runId);
		if (!fresh) return;
		let next: StoredRun = fresh;
		const merged = mergeSeen(fresh.job?.seen, members);
		if (fresh.job && !sameSeen(merged, fresh.job.seen ?? []))
			next = { ...next, job: { ...fresh.job, seen: merged } };
		if (extended) next = { ...next, lastExtendedAt: now };
		if (next !== fresh && !(await this.isReleased(job.runId)))
			await this.saveRun(next);
	}

	private failed(job: JobRecord, error: string): JobStatus {
		const now = new Date(this.deps.clock()).toISOString();
		return {
			state: "failed",
			startedAt: new Date(job.startedAt).toISOString(),
			updatedAt: now,
			error,
		};
	}

	private running(job: JobRecord): JobStatus {
		return {
			state: "running",
			startedAt: new Date(job.startedAt).toISOString(),
			updatedAt: new Date(this.deps.clock()).toISOString(),
		};
	}

	/** Reads `status.json` and process liveness. A status file that fails the
	 * schema is a failed job with a short reason. A missing status while the
	 * process lives means running, and a dead process with no final status means
	 * failed. A lost session is a failed job, never a resume. */
	async pollJob(job: JobRecord): Promise<JobStatus> {
		assertRunId(job.runId);
		const { client, root, clock } = this.deps;
		const ref = refOf(job.slot);
		const jobDir = jobDirOf(root, job.runId);
		const readStatus = async (): Promise<
			{ status: JobStatus | null } | { failure: JobStatus }
		> => {
			let raw: Uint8Array | null;
			try {
				raw = await client.readFile(
					ref,
					`${jobDir}/status.json`,
					MAX_STATUS_BYTES,
				);
			} catch (error) {
				if (error instanceof FileTooLargeError)
					return { failure: this.failed(job, "status.json is too large") };
				throw error;
			}
			if (raw === null) return { status: null };
			let json: unknown;
			try {
				json = JSON.parse(decode(raw));
			} catch {
				return { failure: this.failed(job, "invalid status.json: not JSON") };
			}
			const parsed = JobStatusSchema.safeParse(json);
			if (!parsed.success)
				return {
					failure: this.failed(
						job,
						`invalid status.json: ${parsed.error.issues
							.map((issue) => issue.path.join(".") || "(root)")
							.join(", ")
							.slice(0, 200)}`,
					),
				};
			return { status: parsed.data };
		};
		try {
			const first = await readStatus();
			if ("failure" in first) return first.failure;
			const status = first.status;
			if (status && status.state !== "running") return status;
			const listing = await client.listCommands(ref);
			const alive =
				jobProcesses(listing, jobDir, job.pid ?? undefined).length > 0;
			if (alive) {
				await this.heartbeat(job, jobMembers(listing, jobDir).map(toSeen));
				return status ?? this.running(job);
			}
			if (
				!status &&
				job.pid === null &&
				clock() - job.startedAt < LAUNCH_GRACE_MS &&
				(await this.readPid(ref, jobDir)) === null
			)
				return this.running(job);
			const last = await readStatus();
			if ("failure" in last) return last.failure;
			if (last.status && last.status.state !== "running") return last.status;
			return this.failed(job, "job exited without a final status");
		} catch (error) {
			if (error instanceof SessionEndedError)
				return this.failed(job, "sandbox session ended");
			throw error;
		}
	}

	/** The bytes of `findings.json`. They are untrusted: the validator parses them. */
	async collect(job: JobRecord): Promise<Uint8Array> {
		assertRunId(job.runId);
		const bytes = await this.deps.client.readFile(
			refOf(job.slot),
			`${jobDirOf(this.deps.root, job.runId)}/findings.json`,
			MAX_FINDINGS_BYTES,
		);
		if (bytes === null) throw new Error("findings.json is missing");
		return bytes;
	}

	/** Marks the job cancelled so a launch still in flight exits, then kills the
	 * job's processes and confirms they are gone. The pid file is written by the
	 * job's own sandbox, so it is never used to pick or filter processes. Nothing
	 * from the job record is signalled on trust: right before each signal a fresh
	 * listing must show the pid carrying the job dir token or with the start time
	 * recorded for it (a reused pid number has a different start time), and a
	 * process group is signalled only while one of its listed members passes that
	 * test. A child that outlives the leader and carries no token is found through
	 * its recorded identity. Failing to write the marker does not stop the
	 * signals; it is rethrown afterwards. With no pid on record it waits briefly
	 * for one to appear. A session that already ended has nothing to kill. After a
	 * cancel that had processes to kill, the sandbox is marked draining before the
	 * first signal is sent, so a crash mid-kill cannot leave it unmarked, because
	 * descendants that leave the process group and drop the token cannot be found
	 * by listing: they are only bounded by the job timeout and session rotation. */
	async cancelJob(job: JobRecord): Promise<void> {
		assertRunId(job.runId);
		const { client, root } = this.deps;
		const ref = refOf(job.slot);
		const jobDir = jobDirOf(root, job.runId);
		try {
			let prepError: unknown;
			try {
				await this.runChecked(ref, "mkdir", ["-p", jobDir], "mkdir for cancel");
				await client.writeFiles(ref, [
					{ path: `${jobDir}/cancelled`, content: "1" },
				]);
			} catch (error) {
				if (error instanceof SessionEndedError) throw error;
				prepError = error;
			}
			let drainError: unknown;
			let drained = false;
			const drain = async () => {
				drained = true;
				await this.drainAfterCancel(job).catch((error) => {
					drainError = error;
				});
			};
			try {
				await this.killJobProcesses(job, ref, jobDir, drain);
			} catch (error) {
				if (!(error instanceof SessionEndedError)) {
					if (!drained) await drain();
					if (
						drainError !== undefined &&
						error instanceof Error &&
						error.cause === undefined
					)
						error.cause = drainError;
				}
				throw error;
			}
			if (prepError !== undefined) {
				if (
					drainError !== undefined &&
					prepError instanceof Error &&
					prepError.cause === undefined
				)
					prepError.cause = drainError;
				throw prepError;
			}
			if (drainError !== undefined) throw drainError;
		} catch (error) {
			if (!(error instanceof SessionEndedError)) throw error;
		}
	}

	/** Drops the cancelled run from the job set and marks its session draining, so
	 * the next admission or sweep rotates the session once no other run is live. */
	private async drainAfterCancel(job: JobRecord) {
		if (job.slot.ephemeral) return;
		const { kv, clock } = this.deps;
		const { sandbox } = job.slot;
		let policyError: unknown;
		await this.withSandboxLock(sandbox, async (token) => {
			await kv.zrem(jobsKey(sandbox), job.runId);
			const record = await readSbx(kv, sandbox);
			if (
				record?.state === "running" &&
				record.sessionId === job.slot.sessionId
			) {
				const narrowed = await this.narrow(
					sandbox,
					record,
					this.holdsLockWith(sandbox, token),
				);
				policyError = narrowed.error;
				await this.writeAfterNarrow(sandbox, token, {
					...narrowed.record,
					state: "draining",
					updatedAt: clock(),
				});
			}
			return true;
		});
		if (policyError !== undefined) throw policyError;
	}

	private async knownSeen(job: JobRecord): Promise<SeenProcess[]> {
		return mergeSeen(job.seen, (await this.loadRun(job.runId))?.job?.seen);
	}

	/** The listed processes that may be signalled and the kill targets for them,
	 * from a fresh listing. A process qualifies by carrying the job dir token or by
	 * matching a recorded identity (pid and start time); the other members of a
	 * group with a qualifying member are covered by signalling the group. */
	private async verifiedTargets(
		ref: SessionRef,
		jobDir: string,
		known: SeenProcess[],
	) {
		const listing = await this.deps.client.listCommands(ref);
		const qualifies = (p: ProcessInfo) =>
			p.pid > 1 &&
			(p.args.split(" ").includes(jobDir) ||
				known.some((k) => k.pid === p.pid && k.startedAt === p.startedAt));
		const groups = new Set(
			listing.filter((p) => qualifies(p) && p.pgid > 1).map((p) => p.pgid),
		);
		const processes = listing.filter(
			(p) => p.pid > 1 && (qualifies(p) || groups.has(p.pgid)),
		);
		const targets = new Set<string>();
		for (const p of processes)
			targets.add(groups.has(p.pgid) ? `-${p.pgid}` : String(p.pid));
		return { processes, targets: [...targets] };
	}

	private async killJobProcesses(
		job: JobRecord,
		ref: SessionRef,
		jobDir: string,
		beforeKill: () => Promise<void>,
	): Promise<boolean> {
		const { client, clock, sleep } = this.deps;
		let known = await this.knownSeen(job);
		const killResults: string[] = [];
		const scan = async () => {
			const found = await this.verifiedTargets(ref, jobDir, known);
			known = mergeSeen(known, found.processes.map(toSeen));
			return found;
		};
		let { processes } = await scan();
		if (processes.length === 0 && job.pid === null) {
			const deadline = clock() + (this.deps.pidWaitMs ?? 1000);
			while (clock() < deadline) {
				await sleep(POLL_STEP_MS);
				processes = (await scan()).processes;
				if (processes.length > 0 || (await this.readPid(ref, jobDir)) !== null)
					break;
			}
		}
		if (processes.length === 0) return false;
		await beforeKill();
		for (const signal of ["-TERM", "-KILL"]) {
			for (const target of (await scan()).targets) {
				if (!(await scan()).targets.includes(target)) continue;
				const result = await client.run(ref, {
					cmd: "kill",
					args: [signal, "--", target],
				});
				if (result.exitCode !== 0)
					killResults.push(
						`kill ${signal} ${target} exited ${result.exitCode}: ${sanitizeLaunchText(result.stderr)}`,
					);
			}
			const deadline = clock() + (this.deps.killGraceMs ?? 10_000);
			do {
				if ((await scan()).processes.length === 0) return true;
				await sleep(500);
			} while (clock() < deadline);
		}
		throw new Error(
			`job ${job.runId} did not exit after SIGKILL${
				killResults.length > 0
					? `; ${killResults.slice(-4).join("; ").slice(0, 1000)}`
					: ""
			}`,
		);
	}

	/** Compensation: always cancels (from a synthetic job when the run record is
	 * missing or corrupt), drops the run from the sandbox's job set and stamps
	 * `last_job_end`. Safe to call again. */
	async releaseSlot(slot: SlotRecord): Promise<void> {
		assertRunId(slot.runId);
		if (slot.ephemeral) return this.releaseUntrusted(slot);
		const { kv, clock } = this.deps;
		await kv.set(releasedKey(slot.runId), "1", SLOT_TTL_SECONDS);
		const run = await this.loadRun(slot.runId);
		await this.cancelJob(
			run?.job ?? {
				runId: slot.runId,
				slot,
				commandId: null,
				pid: null,
				startedAt: clock(),
			},
		);
		let policyError: unknown;
		await this.withSandboxLock(slot.sandbox, async (token) => {
			await kv.zrem(jobsKey(slot.sandbox), slot.runId);
			const record = await readSbx(kv, slot.sandbox);
			if (record) {
				const narrowed = await this.narrow(
					slot.sandbox,
					record,
					this.holdsLockWith(slot.sandbox, token),
				);
				policyError = narrowed.error;
				await this.writeAfterNarrow(slot.sandbox, token, {
					...narrowed.record,
					lastJobEnd: clock(),
				});
			}
			return true;
		});
		await kv.del(slotKey(slot.runId));
		await this.emit({
			type: "job_end",
			runId: slot.runId,
			sandbox: slot.sandbox,
		});
		if (policyError !== undefined) throw policyError;
	}
}

const MAX_SEEN = 64;

const toSeen = ({ pid, pgid, startedAt }: ProcessInfo): SeenProcess => ({
	pid,
	pgid,
	startedAt,
});

const sameSeen = (a: SeenProcess[], b: SeenProcess[]) =>
	a.length === b.length &&
	a.every(
		(entry, i) =>
			entry.pid === b[i]?.pid && entry.startedAt === b[i]?.startedAt,
	);

function mergeSeen(...lists: (SeenProcess[] | undefined)[]): SeenProcess[] {
	const byIdentity = new Map<string, SeenProcess>();
	for (const entry of lists.flatMap((list) => list ?? []))
		byIdentity.set(`${entry.pid}:${entry.startedAt}`, entry);
	return [...byIdentity.values()].slice(-MAX_SEEN);
}

/** The processes that belong to the job in this listing: those carrying the job
 * dir token and every member of a process group that holds one. */
function jobMembers(listing: ProcessInfo[], jobDir: string): ProcessInfo[] {
	const carrying = jobProcesses(listing, jobDir).filter((p) => p.pid > 1);
	const groups = new Set(carrying.map((p) => p.pgid).filter((g) => g > 1));
	return listing.filter(
		(p) => p.pid > 1 && (carrying.includes(p) || groups.has(p.pgid)),
	);
}

function jobsRunning(commands: { args: string }[], jobsDir: string): boolean {
	return commands.some((command) => command.args.includes(`${jobsDir}/`));
}
