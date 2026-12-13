import { z } from "zod";
import type { KvClient } from "../feedback/kv.js";
import {
	DEL_IF_EQ,
	EXPIRE_IF_EQ,
	SET_IF_HELD,
	ZREM_IF_STALE,
} from "../feedback/kv-scripts.js";
import { layoutFor, RUN_ID_RE } from "../materialize/paths.js";
import {
	type ProcessInfo,
	type SandboxClient,
	SessionEndedError,
	SessionNotReadyError,
} from "./client.js";

export const SBX_INDEX = "sbx-index";
export const LOCK_TTL_SECONDS = 120;
export const HEARTBEAT_STALE_MS = 3 * 60_000;
export const TRANSITION_STALE_MS = 5 * 60_000;
const SBX_TTL_SECONDS = 30 * 24 * 60 * 60;
const MAX_RUN_ID_CHARS = 128;
const PENDING_POLL_MS = 500;
const PENDING_WAIT_MS = 30_000;
const DEFAULT_SANDBOX_ROOT = "/vercel/sandbox/rb";

export const sbxKey = (sandbox: string) => `sbx:${sandbox}`;
export const jobsKey = (sandbox: string) => `jobs:${sandbox}`;
export const lockKey = (sandbox: string) => `lock:sbx:${sandbox}`;
/** The sweeper's failure counter for one lifecycle of the sandbox. Generation "0" is the first lifecycle; each force-stop bumps the generation so a late increment lands in a key nobody reads. */
export const sweepFailKey = (sandbox: string, generation = "0") =>
	generation === "0"
		? `sweepfail:${sandbox}`
		: `sweepfail:${sandbox}:${generation}`;
export const sweepGenKey = (sandbox: string) => `sweepgen:${sandbox}`;
export const slotKey = (runId: string) => `run-slot:${runId}`;
/** Process args reach us as one flattened string, so a job dir token can only
 * be matched when the root has no whitespace. The root must also be absolute. */
export function assertSandboxRoot(root: string): string {
	if (!/^\/\S*$/.test(root))
		throw new Error(
			`invalid sandbox root ${JSON.stringify(root)}: it must be absolute and contain no whitespace`,
		);
	return root;
}

export const jobDirOf = (root: string, runId: string) =>
	layoutFor(assertSandboxRoot(root)).jobDir(runId);

/** The sandbox filesystem root the job layer works under. One source for the backend wiring and the reaper. */
export const sandboxRoot = (): string =>
	assertSandboxRoot(process.env.SANDBOX_ROOT || DEFAULT_SANDBOX_ROOT);

const isRunId = (runId: string) =>
	RUN_ID_RE.test(runId) &&
	runId.length <= MAX_RUN_ID_CHARS &&
	runId !== "." &&
	runId !== "..";

export function assertRunId(runId: string): void {
	if (!isRunId(runId)) throw new Error("invalid run id");
}

export function assertRepoId(repoId: number): void {
	if (!Number.isSafeInteger(repoId) || repoId <= 0)
		throw new Error("invalid repo id");
}

const sbxSchema = z
	.object({
		state: z.enum([
			"stopped",
			"starting",
			"running",
			"draining",
			"stopping",
			"maintenance",
		]),
		updatedAt: z.number(),
		sessionId: z.string().min(1).max(200).optional(),
		sessionStartedAt: z.number().optional(),
		tokenMintedAt: z.number().optional(),
		lastJobEnd: z.number().optional(),
		lastMaintenance: z.number().optional(),
		image: z.string().min(1).max(500).optional(),
	})
	.refine(
		(record) =>
			(record.state !== "running" && record.state !== "draining") ||
			record.sessionId !== undefined,
		{ message: "a running sandbox needs a session id" },
	);

export type SbxRecord = z.infer<typeof sbxSchema>;

export class CorruptSandboxRecordError extends Error {
	constructor(sandbox: string) {
		super(`corrupt sandbox record for ${sandbox}`);
		this.name = "CorruptSandboxRecordError";
	}
}

export interface StateDeps {
	kv: KvClient;
	client: SandboxClient;
	clock(): number;
	root: string;
}

/** The session id of a running or draining record. Throws on a record that lacks one. */
export function sessionOf(record: SbxRecord): string {
	if (record.sessionId === undefined) throw new Error("no session id");
	return record.sessionId;
}

export async function readSbx(
	kv: KvClient,
	sandbox: string,
): Promise<SbxRecord | null> {
	const raw = await kv.get(sbxKey(sandbox));
	if (raw === null) return null;
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch {
		throw new CorruptSandboxRecordError(sandbox);
	}
	const parsed = sbxSchema.safeParse(json);
	if (!parsed.success) throw new CorruptSandboxRecordError(sandbox);
	return parsed.data;
}

/** Writes `sbx:<sandbox>` only while `token` still holds the sandbox lock, so a
 * holder whose lock expired cannot overwrite a newer transition. */
export async function writeSbx(
	kv: KvClient,
	sandbox: string,
	token: string,
	record: SbxRecord,
): Promise<void> {
	const written =
		(await kv.eval(
			SET_IF_HELD,
			[lockKey(sandbox), sbxKey(sandbox)],
			[token, JSON.stringify(record), String(SBX_TTL_SECONDS)],
		)) === 1;
	if (!written) throw new Error(`sandbox lock lost for ${sandbox}`);
}

export const tryLock = (kv: KvClient, sandbox: string, token: string) =>
	kv.setNx(lockKey(sandbox), token, LOCK_TTL_SECONDS);

/** Extends the lock's TTL while `token` still holds it. False means the lock is gone or taken. */
export async function renewLock(
	kv: KvClient,
	sandbox: string,
	token: string,
): Promise<boolean> {
	return (
		(await kv.eval(
			EXPIRE_IF_EQ,
			[lockKey(sandbox)],
			[token, String(LOCK_TTL_SECONDS)],
		)) === 1
	);
}

const LOCK_HEARTBEAT_MS = (LOCK_TTL_SECONDS * 1000) / 3;

/** Renews the lock on a timer so work that outlives its TTL keeps it. Returns the
 * function that stops renewing; call it before `unlock`. A lost lock is logged once and
 * ends the renewals, since only the holder's own fenced writes can protect the work. */
export function keepLockAlive(
	kv: KvClient,
	sandbox: string,
	token: string,
): () => void {
	let stopped = false;
	const beat = setInterval(() => {
		renewLock(kv, sandbox, token).then(
			(renewed) => {
				if (renewed || stopped) return;
				clearInterval(beat);
				console.warn("sandbox lock lost while work was running", { sandbox });
			},
			(error) => {
				if (!stopped)
					console.warn("sandbox lock renewal failed", { sandbox, error });
			},
		);
	}, LOCK_HEARTBEAT_MS);
	return () => {
		stopped = true;
		clearInterval(beat);
	};
}

export async function unlock(
	kv: KvClient,
	sandbox: string,
	token: string,
): Promise<void> {
	await kv.eval(DEL_IF_EQ, [lockKey(sandbox)], [token]);
}

/** Stops the sandbox's current session, whichever session id a stale record
 * holds. Throws when a session is still alive afterwards, so the caller never
 * records `stopped` over a running VM. */
export async function stopCurrentSession(
	client: SandboxClient,
	sandbox: string,
	options: { sleep?: (ms: number) => Promise<void>; waitMs?: number } = {},
): Promise<void> {
	const sleep =
		options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	const attempts = Math.ceil(
		(options.waitMs ?? PENDING_WAIT_MS) / PENDING_POLL_MS,
	);
	let current = await client.currentSession(sandbox);
	for (let attempt = 0; current?.status === "pending"; attempt++) {
		if (attempt >= attempts)
			throw new SessionNotReadyError({
				sandbox,
				sessionId: current.sessionId,
			});
		await sleep(PENDING_POLL_MS);
		current = await client.currentSession(sandbox);
	}
	if (!current || current.status === "ended") return;
	try {
		await client.stop({ sandbox, sessionId: current.sessionId });
	} catch (error) {
		if (!(error instanceof SessionEndedError)) throw error;
	}
	const after = await client.currentSession(sandbox);
	if (after && after.status !== "ended")
		throw new Error(`sandbox ${sandbox} still has a live session after stop`);
}

/** Run ids whose heartbeat is newer than the stale cutoff. */
export function freshJobs(
	kv: KvClient,
	sandbox: string,
	nowMs: number,
): Promise<string[]> {
	const cutoff = Math.floor((nowMs - HEARTBEAT_STALE_MS) / 1000);
	return kv.zrangebyscore(jobsKey(sandbox), cutoff, "+inf");
}

/** The listed processes that belong to the job in `jobDir`. The args are
 * untrusted text from inside the VM, so only whole-token matches count. */
export function jobProcesses(
	commands: ProcessInfo[],
	jobDir: string,
	pid?: number,
): ProcessInfo[] {
	return commands.filter(
		(command) =>
			(pid === undefined || command.pid === pid) &&
			command.args.split(" ").includes(jobDir),
	);
}

export function jobProcessAlive(
	commands: ProcessInfo[],
	jobDir: string,
	pid?: number,
): boolean {
	return jobProcesses(commands, jobDir, pid).length > 0;
}

/** Run ids with a live job. A fresh heartbeat counts as live. A stale heartbeat
 * only means "uncertain", so the entry is dropped only when the sandbox has no
 * process for that job. When the command listing fails the error propagates:
 * uncertain is never read as dead. Stale entries are read before fresh ones, so
 * an entry refreshed in between is never dropped. */
export async function liveJobs(
	deps: StateDeps,
	sandbox: string,
	record: SbxRecord | null,
	options: { ignoreStaleProcesses?: boolean } = {},
): Promise<string[]> {
	const { kv, client, clock, root } = deps;
	const cutoff = Math.floor((clock() - HEARTBEAT_STALE_MS) / 1000);
	const stale = await kv.zrangebyscore(jobsKey(sandbox), "-inf", `(${cutoff}`);
	const fresh = await kv.zrangebyscore(jobsKey(sandbox), cutoff, "+inf");
	if (stale.length === 0 || options.ignoreStaleProcesses) return fresh;
	const unknown = () => [...new Set([...fresh, ...stale])];
	if (!record?.sessionId) return unknown();
	const current = await client.currentSession(sandbox);
	if (!current || current.status !== "running") return unknown();
	let commands: ProcessInfo[];
	try {
		commands = await client.listCommands({
			sandbox,
			sessionId: current.sessionId,
		});
	} catch (error) {
		if (error instanceof SessionEndedError) return unknown();
		throw error;
	}
	const refreshed = new Set(await freshJobs(kv, sandbox, clock()));
	const live = [...new Set([...fresh, ...refreshed])];
	for (const runId of stale) {
		if (refreshed.has(runId)) continue;
		if (isRunId(runId) && jobProcessAlive(commands, jobDirOf(root, runId)))
			live.push(runId);
		else
			await kv.eval(ZREM_IF_STALE, [jobsKey(sandbox)], [runId, String(cutoff)]);
	}
	return live;
}
