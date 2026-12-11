import { spawn } from "node:child_process";
import { redact } from "./git.js";
import { isErrno } from "./lock.js";

const MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const STDERR_TAIL = 4096;

/**
 * A failed tool invocation, carrying the redacted argv, exit code, the
 * terminating signal, the spawn error code and the last 4096 chars of redacted
 * stderr. The message never contains URL credentials.
 */
export class ToolError extends Error {
	readonly args: string[];
	readonly stderr: string;

	constructor(
		readonly bin: string,
		args: string[],
		readonly exitCode: number | null,
		stderr: string,
		readonly details: {
			signal?: NodeJS.Signals | null | undefined;
			code?: string | number | null | undefined;
			timedOutMs?: number | undefined;
			reason?: string | undefined;
		} = {},
	) {
		const redacted = args.map(redact);
		const tail = redact(stderr).trim().slice(-STDERR_TAIL);
		const what = `${bin} ${redacted.join(" ")}`;
		super(
			details.timedOutMs !== undefined
				? `${what} timed out after ${details.timedOutMs}ms: ${tail}`
				: details.reason
					? `${what} failed: ${details.reason}`
					: `${what} failed (${
							exitCode === null && details.signal
								? `signal ${details.signal}`
								: `exit ${exitCode}`
						}): ${tail}`,
		);
		this.name = "ToolError";
		this.args = redacted;
		this.stderr = tail;
	}

	get signal(): NodeJS.Signals | null {
		return this.details.signal ?? null;
	}

	get code(): string | number | null {
		return this.details.code ?? null;
	}
}

/**
 * Runs `bin` with argv only (never a shell) and the caller's explicit env
 * (never `process.env`). The child gets its own process group and the whole
 * group is killed after `timeoutMs` (default 10 minutes) or when output
 * exceeds `maxBuffer`. Rejects with a `ToolError` on nonzero exit, timeout,
 * overflow or spawn failure. `maxBuffer` bounds stdout and stderr combined.
 * `ToolError.code` is set only for spawn errors and overflow (an errno or
 * `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`), never for an exit status.
 */
export function runTool(
	bin: string,
	args: string[],
	opts: {
		cwd?: string | undefined;
		env: Record<string, string>;
		timeoutMs?: number | undefined;
		maxBuffer?: number | undefined;
	},
): Promise<{ stdout: string; stderr: string }> {
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxBuffer = opts.maxBuffer ?? MAX_BUFFER;
	return new Promise((resolve, reject) => {
		const child = spawn(bin, args, {
			cwd: opts.cwd,
			env: opts.env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let timedOut = false;
		let overflow = false;
		let spawnError: NodeJS.ErrnoException | null = null;

		let killError: Error | null = null;
		const killGroup = () => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error) {
				if (isErrno(error, "ESRCH")) return;
				const exited = child.exitCode !== null || child.signalCode !== null;
				if (isErrno(error, "EPERM") && exited) return;
				killError = error instanceof Error ? error : new Error(String(error));
			}
		};
		let size = 0;
		const collect = (chunks: Buffer[]) => (chunk: Buffer) => {
			size += chunk.length;
			if (size > maxBuffer) {
				overflow = true;
				killGroup();
				return;
			}
			chunks.push(chunk);
		};
		child.stdout.on("data", collect(out));
		child.stderr.on("data", collect(err));
		child.on("error", (e) => {
			spawnError = e;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
			child.stdout.destroy();
			child.stderr.destroy();
		}, timeoutMs);
		child.once("exit", killGroup);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			const killNote = killError
				? `\ngroup kill failed: ${(killError as Error).message}`
				: "";
			const stderr = Buffer.concat(err).toString("utf8") + killNote;
			if (spawnError) {
				reject(
					new ToolError(bin, args, null, spawnError.message, {
						code: spawnError.code,
						reason: redact(spawnError.message),
					}),
				);
				return;
			}
			if (overflow) {
				reject(
					new ToolError(bin, args, null, stderr, {
						signal,
						code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
						reason: `stdout or stderr exceeded maxBuffer (${maxBuffer} bytes)`,
					}),
				);
				return;
			}
			if (code === 0 && !timedOut) {
				resolve({
					stdout: Buffer.concat(out).toString("utf8"),
					stderr,
				});
				return;
			}
			reject(
				new ToolError(bin, args, code, stderr, {
					signal,
					timedOutMs: timedOut ? timeoutMs : undefined,
				}),
			);
		});
	});
}
