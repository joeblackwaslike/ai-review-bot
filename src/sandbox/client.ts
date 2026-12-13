import {
	APIError,
	type Command,
	type NetworkPolicy,
	type NetworkPolicyRule,
	Sandbox,
	type Session,
} from "@vercel/sandbox";

const MAX_OUTPUT_BYTES = 1_000_000;
const MAX_PROCESS_LINES = 5000;
const PS_LINE =
	/^\s*(\d{1,10})\s+(\d{1,10})\s+([A-Z][a-z]{2}\s+[A-Z][a-z]{2}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})(?:\s+(.*))?$/;
const SNAPSHOT_EXPIRATION_MS = 90 * 24 * 60 * 60 * 1000;
const READY_POLL_MS = 500;
const READY_TIMEOUT_MS = 30_000;

export type { NetworkPolicy, NetworkPolicyRule };

export interface SessionRef {
	sandbox: string;
	sessionId: string;
}

export interface SessionInfo extends SessionRef {
	status: "running" | "pending" | "ended";
}

export interface CommandSpec {
	cmd: string;
	args?: string[];
	cwd?: string;
	env?: Record<string, string>;
	detached?: boolean;
}

/** `exitCode` is null for a detached command, which has not finished. */
export interface CommandOutcome {
	commandId: string;
	exitCode: number | null;
	stdout: string;
	stderr: string;
}

/** One process in the sandbox. Its `args` come from inside the VM and are untrusted. */
export interface ProcessInfo {
	pid: number;
	pgid: number;
	/** The process start time as `ps` prints it (`lstart`, normalized to single spaces), the same text for the life of one process. Two listings that show the same pid with different values saw two different processes. */
	startedAt: string;
	args: string;
}

export interface CreateOptions {
	image?: string;
	timeoutMs: number;
	networkPolicy?: NetworkPolicy;
}

/** Options for a throwaway sandbox. The network policy is required so a copy never inherits its source's. */
export interface ForkOptions extends CreateOptions {
	networkPolicy: NetworkPolicy;
}

/** Thrown when a pinned session is no longer the sandbox's running session.
 * The caller treats it as "job lost"; it never resumes the sandbox. */
export class SessionEndedError extends Error {
	constructor(readonly session: SessionRef) {
		super(`session ${session.sessionId} of ${session.sandbox} is not running`);
		this.name = "SessionEndedError";
	}
}

/** Thrown when a session exists but has not started yet. Retry later. */
export class SessionNotReadyError extends Error {
	constructor(readonly session: SessionRef) {
		super(`session ${session.sessionId} of ${session.sandbox} is not ready`);
		this.name = "SessionNotReadyError";
	}
}

/** Thrown when a file is larger than the caller allowed. The file is not buffered past that size. */
export class FileTooLargeError extends Error {
	constructor(
		readonly path: string,
		readonly maxBytes: number,
	) {
		super(`${path} is larger than ${maxBytes} bytes`);
		this.name = "FileTooLargeError";
	}
}

/** The process listing is larger than the cap, so it cannot say whether a job is live. This is a property of the sandbox's contents, not a sign that the sweep itself is broken. */
export class ProcessListTooLargeError extends Error {
	constructor() {
		super("process list too large");
		this.name = "ProcessListTooLargeError";
	}
}

/** A command printed more than the output cap, so the part we read is not its output. */
export class CommandOutputTooLargeError extends Error {
	constructor(readonly maxBytes: number) {
		super(`command output is larger than ${maxBytes} bytes`);
		this.name = "CommandOutputTooLargeError";
	}
}

/** The only surface the orchestrator uses on Vercel Sandbox. Every call except
 * `getOrCreate` is pinned to a session id and fails with `SessionEndedError`
 * instead of waking a stopped sandbox. */
export interface SandboxClient {
	/** Finds the named persistent sandbox or creates it, resumes it and waits until it runs.
	 * `options` apply only when the sandbox is created; an existing sandbox keeps its settings. */
	getOrCreate(name: string, options: CreateOptions): Promise<SessionInfo>;
	/** Creates the non-persistent sandbox `name` from the latest snapshot of `source`, running, with exactly `options.networkPolicy`.
	 * When `source` does not exist it creates a cold sandbox from `options.image` instead. Nothing it writes outlives it. */
	forkFrom(
		source: string,
		name: string,
		options: ForkOptions,
	): Promise<SessionInfo>;
	/** Reads the sandbox's current session without resuming it; null when the sandbox does not exist. */
	currentSession(name: string): Promise<SessionInfo | null>;
	/** Deletes the sandbox with its snapshots so the next `getOrCreate` builds it from `options.image`. A sandbox that does not exist counts as removed. */
	remove(name: string): Promise<void>;
	run(session: SessionRef, command: CommandSpec): Promise<CommandOutcome>;
	writeFiles(
		session: SessionRef,
		files: { path: string; content: string | Uint8Array }[],
	): Promise<void>;
	/** Null when the file does not exist; throws FileTooLargeError past `maxBytes`, reading at most one chunk beyond. */
	readFile(
		session: SessionRef,
		path: string,
		maxBytes: number,
	): Promise<Uint8Array | null>;
	stop(session: SessionRef): Promise<void>;
	update(
		session: SessionRef,
		change: { networkPolicy: NetworkPolicy },
	): Promise<void>;
	extendTimeout(session: SessionRef, durationMs: number): Promise<void>;
	/** The exit code and stderr of a command started earlier. `exitCode` is null while it still runs. Used to see a detached launch die at once. */
	commandResult(
		session: SessionRef,
		commandId: string,
	): Promise<{ exitCode: number | null; stderr: string }>;
	/** Processes running in the session. The Sandbox SDK has no command-listing call, so this reads `ps`.
	 * Throws when `ps` fails or prints nothing: an empty list is never an answer. */
	listCommands(session: SessionRef): Promise<ProcessInfo[]>;
}

export interface VercelClientOptions {
	sleep?(ms: number): Promise<void>;
	now?(): number;
	readyTimeoutMs?: number;
}

/** Parses `ps -eo pid=,pgid=,args=` output from inside the sandbox. Lines that
 * do not match are dropped. A listing with more than `MAX_PROCESS_LINES` lines
 * is rejected, never returned in part. Args are kept whole, because the
 * caller matches a job dir token anywhere in them; the 1 MB output cap bounds
 * their size. */
export function parseProcessList(output: string): ProcessInfo[] {
	const lines = output.split("\n").filter((line) => line.trim() !== "");
	if (lines.length > MAX_PROCESS_LINES) throw new ProcessListTooLargeError();
	const processes: ProcessInfo[] = [];
	for (const line of lines) {
		const match = PS_LINE.exec(line);
		if (!match) continue;
		const pid = Number(match[1]);
		const pgid = Number(match[2]);
		if (!Number.isSafeInteger(pid) || !Number.isSafeInteger(pgid)) continue;
		processes.push({
			pid,
			pgid,
			startedAt: (match[3] ?? "").replaceAll(/\s+/g, " "),
			args: match[4] ?? "",
		});
	}
	return processes;
}

function statusOf(raw: string): SessionInfo["status"] {
	if (raw === "running") return "running";
	if (raw === "pending") return "pending";
	return "ended";
}

function isNotFound(error: unknown): boolean {
	return error instanceof APIError && error.response.status === 404;
}

function infoOf(sandbox: Sandbox): SessionInfo | null {
	let session: Session;
	try {
		session = sandbox.currentSession();
	} catch {
		return null;
	}
	return {
		sandbox: sandbox.name,
		sessionId: session.sessionId,
		status: statusOf(session.status),
	};
}

async function pinned(ref: SessionRef): Promise<Session> {
	let sandbox: Sandbox;
	try {
		sandbox = await Sandbox.get({ name: ref.sandbox, resume: false });
	} catch (error) {
		if (isNotFound(error)) throw new SessionEndedError(ref);
		throw error;
	}
	let session: Session;
	try {
		session = sandbox.currentSession();
	} catch {
		throw new SessionEndedError(ref);
	}
	if (session.sessionId !== ref.sessionId) throw new SessionEndedError(ref);
	const status = statusOf(session.status);
	if (status === "pending") throw new SessionNotReadyError(ref);
	if (status !== "running") throw new SessionEndedError(ref);
	return session;
}

/** Reads a finished command's output through the log stream. The cap counts
 * bytes across both streams together. Past it, reading stops and `truncated`
 * is set; the text read so far is not the whole output. */
async function boundedOutput(command: Command, maxBytes: number) {
	const out = { stdout: "", stderr: "", truncated: false };
	let total = 0;
	const logs = command.logs();
	try {
		for await (const line of logs) {
			total += Buffer.byteLength(line.data);
			if (total > maxBytes) {
				out.truncated = true;
				break;
			}
			if (line.stream === "stdout") out.stdout += line.data;
			else out.stderr += line.data;
		}
	} finally {
		logs.close();
	}
	return out;
}

/** SandboxClient over `@vercel/sandbox`. The SDK is imported nowhere else. */
export function createVercelSandboxClient(
	options: VercelClientOptions = {},
): SandboxClient {
	const sleep =
		options.sleep ?? ((ms: number) => new Promise((r) => setTimeout(r, ms)));
	const now = options.now ?? Date.now;
	const readyTimeoutMs = options.readyTimeoutMs ?? READY_TIMEOUT_MS;

	async function runChecked(
		ref: SessionRef,
		command: CommandSpec,
	): Promise<CommandOutcome & { truncated: boolean }> {
		const session = await pinned(ref);
		const params = {
			cmd: command.cmd,
			...(command.args === undefined ? {} : { args: command.args }),
			...(command.cwd === undefined ? {} : { cwd: command.cwd }),
			...(command.env === undefined ? {} : { env: command.env }),
		};
		if (command.detached) {
			const started = await session.runCommand({ ...params, detached: true });
			return {
				commandId: started.cmdId,
				exitCode: null,
				stdout: "",
				stderr: "",
				truncated: false,
			};
		}
		const finished = await session.runCommand(params);
		const output = await boundedOutput(finished, MAX_OUTPUT_BYTES);
		return {
			commandId: finished.cmdId,
			exitCode: finished.exitCode,
			...output,
		};
	}

	async function awaitRunning(
		name: string,
		sandbox: Sandbox,
	): Promise<SessionInfo> {
		let info = infoOf(sandbox);
		const deadline = now() + readyTimeoutMs;
		while (info?.status === "pending") {
			if (now() >= deadline)
				throw new SessionNotReadyError({
					sandbox: name,
					sessionId: info.sessionId,
				});
			await sleep(READY_POLL_MS);
			info = infoOf(await Sandbox.get({ name, resume: false }));
		}
		if (info?.status !== "running")
			throw new Error(`sandbox ${name} did not resume`);
		return info;
	}

	return {
		async getOrCreate(name, create) {
			const sandbox = await Sandbox.getOrCreate({
				name,
				persistent: true,
				resume: true,
				timeout: create.timeoutMs,
				...(create.image === undefined ? {} : { image: create.image }),
				...(create.networkPolicy === undefined
					? {}
					: { networkPolicy: create.networkPolicy }),
				snapshotExpiration: SNAPSHOT_EXPIRATION_MS,
				keepLastSnapshots: { count: 2, deleteEvicted: true },
			});
			return awaitRunning(name, sandbox);
		},
		async forkFrom(source, name, create) {
			const common = {
				name,
				persistent: false,
				timeout: create.timeoutMs,
				networkPolicy: create.networkPolicy,
			};
			let sandbox: Sandbox;
			try {
				sandbox = await Sandbox.fork({
					sourceSandbox: source,
					...common,
					env: {},
					ports: [],
					tags: {},
					mounts: {},
					credentials: {},
				});
			} catch (error) {
				if (!isNotFound(error)) throw error;
				sandbox = await Sandbox.create({
					...common,
					...(create.image === undefined ? {} : { image: create.image }),
				});
			}
			try {
				return await awaitRunning(name, sandbox);
			} catch (error) {
				try {
					await sandbox.stop();
				} catch (stopError) {
					console.error("could not stop a sandbox that never became ready", {
						sandbox: name,
						error: stopError instanceof Error ? stopError.name : "Error",
					});
				}
				throw error;
			}
		},
		async currentSession(name) {
			try {
				return infoOf(await Sandbox.get({ name, resume: false }));
			} catch (error) {
				if (isNotFound(error)) return null;
				throw error;
			}
		},
		async remove(name) {
			try {
				const sandbox = await Sandbox.get({ name, resume: false });
				await sandbox.delete({ deleteOrphanSnapshots: true });
			} catch (error) {
				if (!isNotFound(error)) throw error;
			}
		},
		async run(ref, command) {
			const { truncated, ...outcome } = await runChecked(ref, command);
			if (truncated) throw new CommandOutputTooLargeError(MAX_OUTPUT_BYTES);
			return outcome;
		},
		async writeFiles(ref, files) {
			await (await pinned(ref)).writeFiles(files);
		},
		async readFile(ref, path, maxBytes) {
			const stream = await (await pinned(ref)).readFile({ path });
			if (stream === null) return null;
			const chunks: Buffer[] = [];
			let total = 0;
			for await (const chunk of stream as AsyncIterable<Buffer | string>) {
				const buffer = typeof chunk === "string" ? Buffer.from(chunk) : chunk;
				total += buffer.length;
				if (total > maxBytes) {
					(stream as { destroy?: () => void }).destroy?.();
					throw new FileTooLargeError(path, maxBytes);
				}
				chunks.push(buffer);
			}
			return new Uint8Array(Buffer.concat(chunks));
		},
		async stop(ref) {
			await (await pinned(ref)).stop();
		},
		async update(ref, change) {
			await (await pinned(ref)).update(change);
		},
		async extendTimeout(ref, durationMs) {
			await (await pinned(ref)).extendTimeout(durationMs);
		},
		async commandResult(ref, commandId) {
			const command = await (await pinned(ref)).getCommand(commandId);
			if (command.exitCode === null) return { exitCode: null, stderr: "" };
			const output = await boundedOutput(command, MAX_OUTPUT_BYTES);
			if (output.truncated)
				throw new CommandOutputTooLargeError(MAX_OUTPUT_BYTES);
			return { exitCode: command.exitCode, stderr: output.stderr };
		},
		async listCommands(ref) {
			const listing = await runChecked(ref, {
				cmd: "ps",
				args: ["-eo", "pid=,pgid=,lstart=,args="],
				env: { LC_ALL: "C", TZ: "UTC" },
			});
			if (listing.exitCode !== 0)
				throw new Error(`ps exited with ${listing.exitCode}`);
			if (listing.truncated) throw new ProcessListTooLargeError();
			const processes = parseProcessList(listing.stdout);
			if (processes.length === 0) throw new Error("ps listed no processes");
			return processes;
		},
	};
}
