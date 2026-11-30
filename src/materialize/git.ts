import { execFile } from "node:child_process";

const MAX_BUFFER = 256 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MESSAGE_STDERR_LIMIT = 4096;

function redact(text: string): string {
	return text.replace(/:\/\/[^\s/]*@/g, "://***@");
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
			signal?: NodeJS.Signals | null;
			code?: string | number | null;
			timedOutMs?: number;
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
 * Kills git after `timeoutMs` (default 10 minutes). Rejects with a `GitError`
 * carrying the exit code and stderr. It exists next to `defaultGitRunner`
 * (src/sources.ts) because that one is sync and cwd-bound; this one is async,
 * takes an explicit env and can target a bare repo with `gitDir`.
 */
export function runGit(
	args: string[],
	opts: {
		cwd?: string;
		gitDir?: string;
		env: Record<string, string>;
		input?: Buffer;
		timeoutMs?: number;
		maxBuffer?: number;
	},
): Promise<{ stdout: Buffer }> {
	const argv = opts.gitDir ? ["--git-dir", opts.gitDir, ...args] : args;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			argv,
			{
				cwd: opts.cwd,
				env: opts.env,
				encoding: "buffer",
				maxBuffer: opts.maxBuffer ?? MAX_BUFFER,
				timeout: timeoutMs,
				killSignal: "SIGKILL",
			},
			(err, stdout, stderr) => {
				if (!err) return resolve({ stdout });
				const code = err.code;
				reject(
					new GitError(
						argv,
						typeof code === "number" ? code : null,
						typeof code === "number" ? stderr.toString("utf8") : err.message,
						{
							signal: err.signal,
							code,
							timedOutMs:
								err.killed &&
								err.signal === "SIGKILL" &&
								err.code !== "ERR_CHILD_PROCESS_STDIO_MAXBUFFER"
									? timeoutMs
									: undefined,
							cause: new Error(redact(err.message.split("\n")[0] ?? "")),
						},
					),
				);
			},
		);
		child.stdin?.on("error", () => {});
		if (opts.input) child.stdin?.end(opts.input);
		else child.stdin?.end();
	});
}
