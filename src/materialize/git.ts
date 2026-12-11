import { spawn } from "node:child_process";

const MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MESSAGE_STDERR_LIMIT = 4096;

/** Masks `://user:pass@` credentials in `text`. */
export function redact(text: string): string {
	return text.replaceAll(/:\/\/[^\s/]*@/g, "://***@");
}

/**
 * A failed git invocation, carrying the redacted argv, exit code, redacted
 * stderr, the terminating signal and the spawn error code. The message never contains
 * URL credentials and quotes at most 4096 chars of stderr.
 */
export class GitError extends Error {
	readonly args: string[];
	readonly stderr: string;

	constructor(
		args: string[],
		readonly exitCode: number | null,
		stderr: string,
		readonly details: {
			signal?: NodeJS.Signals | null | undefined;
			code?: string | number | null | undefined;
			timedOutMs?: number | undefined;
			cause?: unknown;
		} = {},
	) {
		const redacted = args.map(redact);
		const cleanStderr = redact(stderr);
		const shown = cleanStderr.trim().slice(0, MESSAGE_STDERR_LIMIT);
		super(
			details.timedOutMs === undefined
				? `git ${redacted.join(" ")} failed (exit ${exitCode}): ${shown}`
				: `git ${redacted.join(" ")} timed out after ${details.timedOutMs}ms: ${shown}`,
			{ cause: details.cause },
		);
		this.name = "GitError";
		this.args = redacted;
		this.stderr = cleanStderr;
	}

	get signal(): NodeJS.Signals | null {
		return this.details.signal ?? null;
	}

	get code(): string | number | null {
		return this.details.code ?? null;
	}
}

/**
 * Runs git with argv only and the caller's explicit env (never `process.env`).
 * Runs git in its own process group and kills the whole group after
 * `timeoutMs` (default 10 minutes), so transport helpers cannot outlive it. Rejects with a `GitError`
 * carrying the exit code and stderr. It exists next to `defaultGitRunner`
 * (src/sources.ts) because that one is sync and cwd-bound; this one is async,
 * takes an explicit env and can target a bare repo with `gitDir`.
 */
export function runGit(
	args: string[],
	opts: {
		cwd?: string | undefined;
		gitDir?: string | undefined;
		env: Record<string, string>;
		input?: Buffer | undefined;
		timeoutMs?: number | undefined;
		maxBuffer?: number | undefined;
	},
): Promise<{ stdout: Buffer }> {
	const argv = opts.gitDir ? ["--git-dir", opts.gitDir, ...args] : args;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const maxBuffer = opts.maxBuffer ?? MAX_BUFFER;
	return new Promise((resolve, reject) => {
		const child = spawn("git", argv, {
			cwd: opts.cwd,
			env: opts.env,
			detached: true,
			stdio: ["pipe", "pipe", "pipe"],
		});
		const out: Buffer[] = [];
		const err: Buffer[] = [];
		let timedOut = false;
		let overflow = false;
		let spawnError: Error | null = null;

		const killGroup = () => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch {}
		};
		const collect = (chunks: Buffer[]) => {
			let size = 0;
			return (chunk: Buffer) => {
				size += chunk.length;
				if (size > maxBuffer) {
					overflow = true;
					killGroup();
					return;
				}
				chunks.push(chunk);
			};
		};
		child.stdout.on("data", collect(out));
		child.stderr.on("data", collect(err));
		child.stdin.on("error", () => {});
		child.on("error", (e) => {
			spawnError = e;
		});
		const timer = setTimeout(() => {
			timedOut = true;
			killGroup();
		}, timeoutMs);
		child.once("exit", killGroup);
		child.once("close", (code, signal) => {
			clearTimeout(timer);
			killGroup();
			if (spawnError) {
				const e = spawnError as NodeJS.ErrnoException;
				reject(
					new GitError(argv, null, e.message, {
						signal: null,
						code: e.code,
						cause: new Error(redact(e.message)),
					}),
				);
				return;
			}
			if (overflow) {
				const message = `stdout or stderr exceeded maxBuffer (${maxBuffer} bytes)`;
				reject(
					new GitError(argv, null, message, {
						signal,
						code: "ERR_CHILD_PROCESS_STDIO_MAXBUFFER",
						cause: new Error(message),
					}),
				);
				return;
			}
			if (code === 0 && !timedOut) {
				resolve({ stdout: Buffer.concat(out) });
				return;
			}
			reject(
				new GitError(argv, code, Buffer.concat(err).toString("utf8"), {
					signal,
					code,
					timedOutMs: timedOut ? timeoutMs : undefined,
					cause: new Error(
						timedOut
							? `git killed after ${timeoutMs}ms`
							: `git exited with ${code === null ? `signal ${signal}` : `code ${code}`}`,
					),
				}),
			);
		});
		if (opts.input) child.stdin.end(opts.input);
		else child.stdin.end();
	});
}
