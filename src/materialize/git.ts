import { execFile } from "node:child_process";

const MAX_BUFFER = 256 * 1024 * 1024;

/** A failed git invocation, carrying the argv, exit code and stderr. */
export class GitError extends Error {
	constructor(
		readonly args: string[],
		readonly exitCode: number | null,
		readonly stderr: string,
	) {
		super(`git ${args.join(" ")} failed (exit ${exitCode}): ${stderr.trim()}`);
		this.name = "GitError";
	}
}

/**
 * Runs git with argv only and the caller's explicit env (never `process.env`).
 * Rejects with a `GitError` carrying the exit code and stderr.
 */
export function runGit(
	args: string[],
	opts: {
		cwd?: string;
		gitDir?: string;
		env: Record<string, string>;
		input?: Buffer;
	},
): Promise<{ stdout: Buffer }> {
	const argv = opts.gitDir ? ["--git-dir", opts.gitDir, ...args] : args;
	return new Promise((resolve, reject) => {
		const child = execFile(
			"git",
			argv,
			{
				cwd: opts.cwd,
				env: opts.env,
				encoding: "buffer",
				maxBuffer: MAX_BUFFER,
			},
			(err, stdout, stderr) => {
				if (!err) return resolve({ stdout });
				const code = (err as NodeJS.ErrnoException & { code?: unknown }).code;
				reject(
					new GitError(
						argv,
						typeof code === "number" ? code : null,
						typeof code === "number" ? stderr.toString("utf8") : err.message,
					),
				);
			},
		);
		if (opts.input) child.stdin?.end(opts.input);
		else child.stdin?.end();
	});
}
