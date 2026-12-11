import { spawn } from "node:child_process";
import { mkdir, rm } from "node:fs/promises";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { GitError, runGit } from "./git.js";
import { isErrno } from "./lock.js";

const DEFAULT_MAX_MATCHES = 200;
const DEFAULT_MAX_BYTES = 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 30_000;
const MAX_PATTERN_LENGTH = 4096;
const MAX_LINE_TEXT = 500;
const STDERR_TAIL = 2048;
const MAX_EVENT_CHARS = 256 * 1024;
const MAX_TIMER_MS = 2_147_483_647;

const RG_FLAGS = [
	"--no-config",
	"--no-ignore",
	"--hidden",
	"--no-follow",
	"--glob",
	"!.git",
	"--glob",
	"!**/node_modules/**",
	"--glob",
	"!.serena/**",
	"--json",
];

/** One ripgrep match: a worktree-relative path, 1-based line and trimmed line text. */
export interface TextMatch {
	path: string;
	line: number;
	text: string;
}

/**
 * Result of `searchText`. `skipped` counts matches dropped for undecodable or
 * oversized content; `partial` is true when rg exited 2 after finding matches,
 * with the stderr tail in `stderr`.
 */
export interface SearchResult {
	matches: TextMatch[];
	truncated: boolean;
	skipped: number;
	partial: boolean;
	stderr: string;
}

interface RgText {
	text?: string;
	bytes?: string;
}

function assertPattern(pattern: string): void {
	if (pattern.length === 0 || pattern.length > MAX_PATTERN_LENGTH) {
		throw new Error(
			`invalid pattern: expected 1 to ${MAX_PATTERN_LENGTH} characters`,
		);
	}
	if (pattern.includes("\0")) {
		throw new Error("invalid pattern: must not contain NUL");
	}
}

function decodeStrict(value: RgText | undefined): string | null {
	if (value?.text !== undefined) return value.text;
	if (value?.bytes === undefined) return null;
	const raw = Buffer.from(value.bytes, "base64");
	const decoded = raw.toString("utf8");
	return Buffer.from(decoded, "utf8").equals(raw) ? decoded : null;
}

type ParsedLine = { match: TextMatch } | { skipped: true } | { ignored: true };

function parseLine(line: string): ParsedLine {
	let event: {
		type?: string;
		data?: {
			path?: RgText;
			lines?: RgText;
			line_number?: number;
		};
	};
	try {
		event = JSON.parse(line);
	} catch (error) {
		throw new Error(
			`failed to parse rg output line: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	if (event.type !== "match" || !event.data) return { ignored: true };
	const path = decodeStrict(event.data.path);
	const text = decodeStrict(event.data.lines);
	const lineNumber = event.data.line_number;
	if (path === null || text === null || typeof lineNumber !== "number") {
		return { skipped: true };
	}
	return {
		match: {
			path,
			line: lineNumber,
			text: text.replace(/\r?\n$/, "").slice(0, MAX_LINE_TEXT),
		},
	};
}

function assertLimit(label: string, value: number): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`invalid ${label}: expected a positive integer`);
	}
}

/**
 * Searches a worktree with ripgrep (spec section 8): `cwd` is the worktree, ignore
 * files and rg config are bypassed, symlinks are not followed and `.git`,
 * `node_modules` and `.serena` are skipped. The pattern is a regex unless
 * `fixedStrings` is set. Stops rg and reports `truncated` once `maxMatches`
 * (default 200) is exceeded or `maxBytes` of output (default 1 MB) is reached.
 * `skipped` counts matches that could not be reported: a path or line that is
 * not valid UTF-8, or an output event over 256 KB (rg's JSON output has no
 * line-length cap, so a huge line is dropped here). Exit 1 is no
 * matches. Exit 2 with matches returns them with `partial: true` and the stderr
 * tail; without matches it throws. A malformed output line, any other failure
 * or a `timeoutMs` (default 30 s) kill throws.
 */
export async function searchText(
	cwd: string,
	pattern: string,
	opts: {
		env: Record<string, string>;
		maxMatches?: number;
		maxBytes?: number;
		timeoutMs?: number;
		fixedStrings?: boolean;
	},
): Promise<SearchResult> {
	assertPattern(pattern);
	const maxMatches = opts.maxMatches ?? DEFAULT_MAX_MATCHES;
	const maxBytes = opts.maxBytes ?? DEFAULT_MAX_BYTES;
	const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	assertLimit("maxMatches", maxMatches);
	assertLimit("maxBytes", maxBytes);
	assertLimit("timeoutMs", timeoutMs);
	const args = [
		...RG_FLAGS,
		...(opts.fixedStrings ? ["-F"] : []),
		"--",
		pattern,
	];
	return new Promise((resolvePromise, reject) => {
		const child = spawn("rg", args, {
			cwd,
			env: opts.env,
			detached: true,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const matches: TextMatch[] = [];
		let stderr: Buffer = Buffer.alloc(0);
		let pending = "";
		let bytes = 0;
		let skipped = 0;
		let discarding = false;
		let truncated = false;
		let settled = false;
		let killError: Error | null = null;

		const killGroup = () => {
			if (child.pid === undefined) return;
			try {
				process.kill(-child.pid, "SIGKILL");
			} catch (error) {
				const gone = isErrno(error, "ESRCH") || isErrno(error, "EPERM");
				if (!gone) killError = error as Error;
			}
		};
		const settle = (done: () => void, kill: boolean) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			if (kill) killGroup();
			if (killError) {
				reject(killError);
				return;
			}
			done();
		};
		const fail = (err: Error) => {
			settle(() => {
				reject(err);
			}, true);
		};
		const truncate = () => {
			truncated = true;
			killGroup();
		};
		const take = (line: string) => {
			if (truncated || line === "") return;
			let parsed: ParsedLine;
			try {
				parsed = parseLine(line);
			} catch (error) {
				fail(error as Error);
				return;
			}
			if ("skipped" in parsed) {
				skipped++;
				return;
			}
			if (!("match" in parsed)) return;
			if (matches.length >= maxMatches) {
				truncate();
				return;
			}
			matches.push(parsed.match);
		};

		child.stdout.setEncoding("utf8");
		child.stdout.on("data", (chunk: string) => {
			if (truncated || settled) return;
			pending += chunk;
			for (
				let end = pending.indexOf("\n");
				end >= 0 && !truncated && !settled;
				end = pending.indexOf("\n")
			) {
				const line = pending.slice(0, end);
				pending = pending.slice(end + 1);
				if (discarding) {
					discarding = false;
				} else if (line.length > MAX_EVENT_CHARS) {
					skipped++;
				} else {
					bytes += Buffer.byteLength(line) + 1;
					if (bytes > maxBytes) {
						truncate();
						return;
					}
					take(line);
				}
			}
			if (pending.length > MAX_EVENT_CHARS) {
				if (!discarding) skipped++;
				discarding = true;
				pending = "";
			}
		});
		child.stderr.on("data", (chunk: Buffer) => {
			stderr = Buffer.concat([stderr, chunk]).subarray(-STDERR_TAIL);
		});
		child.on("error", (e) => {
			fail(new Error(`rg failed to start: ${e.message}`));
		});
		const timer = setTimeout(
			() => {
				fail(new Error(`rg timed out after ${timeoutMs}ms`));
			},
			Math.min(timeoutMs, MAX_TIMER_MS),
		);
		child.once("close", (code) => {
			if (!truncated && !discarding) take(pending);
			settle(() => {
				const tail = stderr.toString("utf8").trim();
				if (truncated || code === 0 || code === 1) {
					resolvePromise({
						matches,
						truncated,
						skipped,
						partial: false,
						stderr: "",
					});
					return;
				}
				if (code === 2 && matches.length > 0) {
					resolvePromise({
						matches,
						truncated,
						skipped,
						partial: true,
						stderr: tail,
					});
					return;
				}
				reject(new Error(`rg failed (exit ${code}): ${tail}`));
			}, truncated);
		});
	});
}

function assertUnderJobs(ctx: CacheContext, jobDir: string): void {
	const jobsRoot = resolve(ctx.layout.root, "jobs");
	const rel = relative(jobsRoot, resolve(jobDir));
	if (
		rel === "" ||
		rel === ".." ||
		rel.startsWith(`..${sep}`) ||
		isAbsolute(rel)
	) {
		throw new Error(
			"invalid jobDir: must be a directory under the layout's jobs",
		);
	}
}

/**
 * Checks out the merge base into `<jobDir>/base` (spec section 8, base-side
 * search), runs `fn` with that path and removes the worktree afterwards. A stale
 * `base` from a killed job is removed first. If `fn` throws, its error wins over
 * any cleanup failure.
 */
export async function withBaseWorktree<T>(
	ctx: CacheContext,
	a: { mergeBase: string; jobDir: string },
	fn: (path: string) => Promise<T>,
): Promise<T> {
	assertSha("mergeBase", a.mergeBase);
	assertUnderJobs(ctx, a.jobDir);
	const gitDir = ctx.layout.cacheDir(ctx.repoId);
	const { env } = ctx;
	const path = join(a.jobDir, "base");
	const remove = async () => {
		try {
			await runGit(["worktree", "remove", "--force", path], { gitDir, env });
		} catch (error) {
			if (!(error instanceof GitError)) throw error;
		}
		await rm(path, { recursive: true, force: true });
		await runGit(["worktree", "prune"], { gitDir, env });
	};
	await mkdir(a.jobDir, { recursive: true });
	await remove();
	let result: T;
	try {
		await runGit(["worktree", "add", "--detach", path, a.mergeBase], {
			gitDir,
			env,
		});
		result = await fn(path);
	} catch (error) {
		await remove().catch(() => {});
		throw error;
	}
	await remove();
	return result;
}
