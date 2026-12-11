import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { GitRunner } from "./tool-set.js";

const run = promisify(execFile);

export const TRUNCATED_MARK = "\u0000truncated";

const DEFAULT_MAX_BYTES = 4 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 25_000;

export interface GitRunnerOptions {
	cwd: string;
	baseSha: string;
	headSha: string;
	env: NodeJS.ProcessEnv;
	maxBytes?: number;
	timeoutMs?: number;
}

/** A git runner over a checkout. Output past the byte cap, or a run past the timeout, returns what was read followed by `TRUNCATED_MARK` instead of failing. */
export function createGitRunner(options: GitRunnerOptions): GitRunner {
	const { cwd, env, baseSha, headSha } = options;
	return {
		baseSha,
		headSha,
		async run(args, callOptions) {
			try {
				const { stdout } = await run("git", args, {
					cwd,
					env,
					encoding: "utf8",
					maxBuffer: options.maxBytes ?? DEFAULT_MAX_BYTES,
					timeout:
						callOptions?.timeoutMs ?? options.timeoutMs ?? DEFAULT_TIMEOUT_MS,
					...(callOptions?.signal ? { signal: callOptions.signal } : {}),
					killSignal: "SIGKILL",
				});
				return stdout;
			} catch (error) {
				const failure = error as NodeJS.ErrnoException & {
					killed?: boolean;
					stdout?: string;
				};
				if (callOptions?.signal?.aborted) throw error;
				const capped = failure.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";
				if (capped || failure.killed === true) {
					return `${failure.stdout ?? ""}${TRUNCATED_MARK}`;
				}
				throw error;
			}
		},
	};
}
