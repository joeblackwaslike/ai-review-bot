import { spawn } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { isolatedEnv } from "./git-env.js";
import { paginate } from "./paging.js";
import { safeGlob } from "./paths.js";
import {
	bytesHoldSecret,
	containsSecret,
	isSensitivePath,
} from "./sensitive-paths.js";
import type { Page, Ref, Site, ToolError, Workspace } from "./types.js";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_MATCHES = 5000;
const MAX_LINE_CHARS = 500;
const MAX_PER_FILE = 20;
const MAX_STDERR_BYTES = 8 * 1024;
const MAX_SCAN_BYTES = 1024 * 1024;
const MAX_LISTED_FAILURES = 5;
const MAX_JSON_LINE_CHARS = 1024 * 1024;
const SEARCH_TIMEOUT_MS = 30_000;
const BAD_ARGS_PATTERN =
	/error parsing glob|regex parse error|not allowed in a regex|exceeds size limit/;
const UNTRUSTED_SKIPS = ["pyproject.toml", "pyrightconfig.json"];

export interface SearchInput {
	pattern: string;
	ref: Ref;
	glob?: string | undefined;
	offset?: number | undefined;
	limit?: number | undefined;
}

export type SearchResult =
	| (Page<{ path: string; line: number; context: string }> & {
			per_file: Record<string, number>;
	  })
	| ToolError;

export interface SearchEnv {
	ws: Workspace;
	signal?: AbortSignal | undefined;
	timeoutMs?: number | undefined;
}

interface RgOutcome {
	matches: Site[];
	capped: boolean;
	status: number | null;
	stderr: string;
	aborted: boolean;
	skippedPaths: number;
	skippedLines: number;
	scan: Map<string, ScanVerdict>;
}

const toolFailed = (message: string, detail?: string): ToolError =>
	detail === undefined
		? { error: "tool_failed", message }
		: { error: "tool_failed", message, detail };

function cut(text: string): string {
	return Array.from(text.slice(0, MAX_LINE_CHARS * 2))
		.slice(0, MAX_LINE_CHARS)
		.join("");
}

function parseMatch(raw: string): Site | "skipped" | undefined {
	let event: {
		type?: string;
		data?: {
			path?: { text?: string; bytes?: string };
			line_number?: number;
			lines?: { text?: string; bytes?: string };
		};
	};
	try {
		event = JSON.parse(raw);
	} catch {
		return undefined;
	}
	const data = event.data;
	if (event.type !== "match" || !data) return undefined;
	const { path, line_number: line, lines } = data;
	if (path?.bytes !== undefined) return "skipped";
	if (path?.text === undefined || line === undefined) return undefined;
	const raw_text =
		lines?.text ??
		(lines?.bytes === undefined
			? ""
			: Buffer.from(lines.bytes, "base64").toString("utf8"));
	const text = raw_text.replace(/\r?\n$/, "");
	if (containsSecret(text)) return undefined;
	return { path: path.text, line, context: cut(text) };
}

function splitLines(
	onLine: (line: string) => void,
	onOversized: () => void,
): { write: (chunk: string) => void; end: () => void } {
	let current = "";
	let discarding = false;
	const write = (chunk: string): void => {
		let start = 0;
		for (;;) {
			const newline = chunk.indexOf("\n", start);
			const end = newline === -1 ? chunk.length : newline;
			const piece = chunk.slice(start, end);
			if (!discarding) {
				if (current.length + piece.length > MAX_JSON_LINE_CHARS) {
					discarding = true;
					current = "";
					onOversized();
				} else {
					current += piece;
				}
			}
			if (newline === -1) return;
			if (!discarding) onLine(current);
			current = "";
			discarding = false;
			start = newline + 1;
		}
	};
	const end = (): void => {
		if (!discarding && current.length > 0) onLine(current);
		current = "";
	};
	return { write, end };
}

type ScanVerdict = "clean" | "secret" | "large" | { failed: string };

function scanFile(
	cwd: string,
	path: string,
	cache: Map<string, ScanVerdict>,
): ScanVerdict {
	const known = cache.get(path);
	if (known !== undefined) return known;
	let verdict: ScanVerdict;
	try {
		const full = join(cwd, path);
		if (statSync(full).size > MAX_SCAN_BYTES) verdict = "large";
		else verdict = bytesHoldSecret(readFileSync(full)) ? "secret" : "clean";
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code ?? "UNKNOWN";
		verdict = code === "ENOENT" ? "clean" : { failed: code };
	}
	cache.set(path, verdict);
	return verdict;
}

function scanNotes(scan: Map<string, ScanVerdict>): string[] {
	const large = [...scan.values()].filter((v) => v === "large").length;
	const failed = [...scan].filter(
		(e): e is [string, { failed: string }] => typeof e[1] === "object",
	);
	const notes: string[] = [];
	if (large > 0) notes.push(`${large} files skipped: over 1 MiB, not scanned`);
	if (failed.length > 0) {
		const listed = failed
			.slice(0, MAX_LISTED_FAILURES)
			.map(([path, e]) => `${e.failed}: ${path}`)
			.join(", ");
		const more =
			failed.length > MAX_LISTED_FAILURES
				? `, and ${failed.length - MAX_LISTED_FAILURES} more`
				: "";
		notes.push(
			`${failed.length} files skipped: could not be scanned (${listed}${more})`,
		);
	}
	return notes;
}

function runRipgrep(
	args: string[],
	cwd: string,
	signal: AbortSignal,
	callerSignal: AbortSignal | undefined,
	excluded: (path: string) => boolean,
): Promise<RgOutcome> {
	return new Promise((resolve, reject) => {
		const child = spawn("rg", args, {
			cwd,
			env: isolatedEnv(),
			signal,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const matches: Site[] = [];
		const scan = new Map<string, ScanVerdict>();
		let capped = false;
		let stderr = "";
		let skippedPaths = 0;
		let skippedLines = 0;
		child.stderr.on("data", (chunk) => {
			if (stderr.length < MAX_STDERR_BYTES) {
				stderr = (stderr + chunk).slice(0, MAX_STDERR_BYTES);
			}
		});
		const lines = splitLines(
			(raw) => {
				if (capped) return;
				const match = parseMatch(raw);
				if (match === "skipped") {
					skippedPaths++;
					return;
				}
				if (!match || excluded(match.path) || isSensitivePath(match.path)) {
					return;
				}
				if (scanFile(cwd, match.path, scan) !== "clean") return;
				if (matches.length >= MAX_MATCHES) {
					capped = true;
					child.kill();
					return;
				}
				matches.push(match);
			},
			() => {
				skippedLines++;
			},
		);
		child.stdout.setEncoding("utf8");
		child.stdout.on("data", lines.write);
		child.stdout.on("end", lines.end);
		child.on("error", (err) => {
			if (err.name === "AbortError") {
				if (callerSignal?.aborted) {
					reject(err);
					return;
				}
				resolve({
					matches,
					capped,
					status: null,
					stderr,
					aborted: true,
					skippedPaths,
					skippedLines,
					scan,
				});
				return;
			}
			reject(err);
		});
		child.on("close", (status) => {
			resolve({
				matches,
				capped,
				status,
				stderr,
				aborted: false,
				skippedPaths,
				skippedLines,
				scan,
			});
		});
	});
}

/** Counts of matches for the 20 files with the most, ties broken by path. */
export function perFile(matches: { path: string }[]): Record<string, number> {
	const counts = new Map<string, number>();
	for (const { path } of matches) counts.set(path, (counts.get(path) ?? 0) + 1);
	const top = [...counts].sort(
		([pa, ca], [pb, cb]) => cb - ca || (pa < pb ? -1 : pa > pb ? 1 : 0),
	);
	return Object.fromEntries(top.slice(0, MAX_PER_FILE));
}

export interface AllMatches {
	matches: Site[];
	capped: boolean;
	notes: string[];
}

/** Run ripgrep once and return every match up to the 5,000 cap, with notes. */
export async function searchAll(
	env: SearchEnv,
	input: Pick<SearchInput, "pattern" | "ref" | "glob">,
): Promise<AllMatches | ToolError> {
	if (input.ref !== "head" && input.ref !== "base") {
		return {
			error: "bad_args",
			message: 'ref must be "head" or "base"',
		};
	}
	const glob = safeGlob(input.glob);
	if (!("ok" in glob)) return glob;

	let root: string | "warming_up";
	try {
		root = input.ref === "head" ? env.ws.headRoot : await env.ws.baseRoot();
	} catch (error) {
		if (env.signal?.aborted) throw error;
		return {
			error: "tool_failed",
			message: "could not prepare the base checkout",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	if (root === "warming_up") {
		return {
			error: "warming_up",
			message: "the base checkout is still being prepared; retry shortly",
		};
	}

	const skips = env.ws.trusted ? [] : UNTRUSTED_SKIPS;
	const args = [
		"--no-config",
		"--json",
		"--no-ignore",
		"--hidden",
		"--no-follow",
		"--sort",
		"path",
		...(glob.glob === undefined ? [] : [`--glob=${glob.glob}`]),
		"--glob",
		"!.git",
		"--glob",
		"!**/node_modules/**",
		"--glob",
		"!.serena/**",
		...skips.flatMap((path) => ["--glob", `!${path}`]),
		"--",
		input.pattern,
	];

	let outcome: RgOutcome;
	try {
		const timeout = AbortSignal.timeout(env.timeoutMs ?? SEARCH_TIMEOUT_MS);
		const signal =
			env.signal === undefined
				? timeout
				: AbortSignal.any([timeout, env.signal]);
		outcome = await runRipgrep(args, root, signal, env.signal, env.ws.excluded);
	} catch (error) {
		if (env.signal?.aborted) throw error;
		return toolFailed("could not run ripgrep", (error as Error).message);
	}
	if (outcome.aborted) {
		return { error: "timeout", message: "search timed out" };
	}
	const notes: string[] = [];
	if (!outcome.capped && outcome.status !== 0 && outcome.status !== 1) {
		const message = outcome.stderr.trim() || `ripgrep exited ${outcome.status}`;
		const noMatches = outcome.matches.length === 0;
		if (
			outcome.status === 2 &&
			noMatches &&
			message.includes("No files were searched")
		) {
			notes.push(
				input.glob === undefined
					? "no files were searched"
					: "no files matched the glob",
			);
		} else if (
			outcome.status === 2 &&
			noMatches &&
			BAD_ARGS_PATTERN.test(message)
		) {
			return { error: "bad_args", message };
		} else if (outcome.status === 2 && !noMatches) {
			notes.push("ripgrep reported errors, results may be incomplete");
		} else {
			return toolFailed("ripgrep failed", message);
		}
	}
	if (outcome.skippedLines > 0) {
		notes.push(`${outcome.skippedLines} lines skipped: longer than 1 MiB`);
	}
	notes.push(...scanNotes(outcome.scan));
	if (outcome.skippedPaths > 0) {
		notes.push(
			`${outcome.skippedPaths} matches skipped: path is not valid UTF-8`,
		);
	}

	notes.push(
		...skips.map((path) => `skipped ${path} on an untrusted workspace`),
	);
	if (outcome.capped) {
		notes.push(`counting stopped at ${MAX_MATCHES} matches`);
	}
	return { matches: outcome.matches, capped: outcome.capped, notes };
}

/** Search one side of the PR with ripgrep and return one page of matching lines. */
export async function search(
	env: SearchEnv,
	input: SearchInput,
): Promise<SearchResult> {
	const all = await searchAll(env, input);
	if ("error" in all) return all;
	const page = paginate(all.matches, {
		offset: input.offset,
		limit: input.limit,
		defaultLimit: DEFAULT_LIMIT,
		maxLimit: MAX_LIMIT,
		totalExact: !all.capped,
		notes: all.notes,
	});
	return { ...page, per_file: perFile(all.matches) };
}
