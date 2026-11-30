import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { paginate } from "./paging.js";
import { safeGlob } from "./paths.js";
import type { Page, Ref, ToolError, Workspace } from "./types.js";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_MATCHES = 5000;
const MAX_LINE_CHARS = 500;
const MAX_PER_FILE = 20;
const UNTRUSTED_SKIPS = ["pyproject.toml", "pyrightconfig.json"];

export interface SearchInput {
	pattern: string;
	ref: Ref;
	glob?: string;
	offset?: number;
	limit?: number;
}

export type SearchResult =
	| (Page<{ path: string; line: number; context: string }> & {
			per_file: Record<string, number>;
	  })
	| ToolError;

interface Match {
	path: string;
	line: number;
	context: string;
}

interface RgOutcome {
	matches: Match[];
	capped: boolean;
	status: number | null;
	stderr: string;
	aborted: boolean;
	skippedPaths: number;
}

const toolFailed = (message: string): ToolError => ({
	error: "tool_failed",
	message,
});

function cut(text: string): string {
	return Array.from(text.slice(0, MAX_LINE_CHARS * 2))
		.slice(0, MAX_LINE_CHARS)
		.join("");
}

function parseMatch(raw: string): Match | "skipped" | undefined {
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
	return { path: path.text, line, context: cut(text) };
}

function runRipgrep(
	args: string[],
	cwd: string,
	signal: AbortSignal | undefined,
	excluded: (path: string) => boolean,
): Promise<RgOutcome> {
	return new Promise((resolve, reject) => {
		const child = spawn("rg", args, {
			cwd,
			signal,
			stdio: ["ignore", "pipe", "pipe"],
		});
		const matches: Match[] = [];
		let capped = false;
		let stderr = "";
		let skippedPaths = 0;
		child.stderr.on("data", (chunk) => {
			stderr += chunk;
		});
		createInterface({ input: child.stdout }).on("line", (raw) => {
			if (capped) return;
			const match = parseMatch(raw);
			if (match === "skipped") {
				skippedPaths++;
				return;
			}
			if (!match || excluded(match.path)) return;
			if (matches.length >= MAX_MATCHES) {
				capped = true;
				child.kill();
				return;
			}
			matches.push(match);
		});
		child.on("error", (err) => {
			if (err.name === "AbortError") {
				resolve({
					matches,
					capped,
					status: null,
					stderr,
					aborted: true,
					skippedPaths,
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
	matches: Match[];
	capped: boolean;
	notes: string[];
}

/** Run ripgrep once and return every match up to the 5,000 cap, with notes. */
export async function searchAll(
	env: { ws: Workspace; signal?: AbortSignal },
	input: Pick<SearchInput, "pattern" | "ref" | "glob">,
): Promise<AllMatches | ToolError> {
	const glob = safeGlob(input.glob);
	if (!("ok" in glob)) return glob;

	const root = input.ref === "head" ? env.ws.headRoot : await env.ws.baseRoot();
	if (root === "warming_up") {
		return {
			error: "warming_up",
			message: "the base checkout is still being prepared; retry shortly",
		};
	}

	const skips = env.ws.trusted ? [] : UNTRUSTED_SKIPS;
	const args = [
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
		outcome = await runRipgrep(args, root, env.signal, env.ws.excluded);
	} catch (err) {
		return toolFailed(`could not run ripgrep: ${(err as Error).message}`);
	}
	if (outcome.aborted) return toolFailed("search was aborted");
	const notes: string[] = [];
	if (!outcome.capped && outcome.status !== 0 && outcome.status !== 1) {
		const message = outcome.stderr.trim() || `ripgrep exited ${outcome.status}`;
		const noMatches = outcome.matches.length === 0;
		if (
			outcome.status === 2 &&
			noMatches &&
			/No files were searched/.test(message)
		) {
			notes.push("no files matched the glob");
		} else if (
			outcome.status === 2 &&
			noMatches &&
			/regex parse error|error parsing|glob/i.test(message)
		) {
			return { error: "bad_args", message };
		} else if (outcome.status === 2 && !noMatches) {
			notes.push(
				`ripgrep reported errors, results may be incomplete: ${message.split("\n")[0]}`,
			);
		} else {
			return toolFailed(message);
		}
	}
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
	env: { ws: Workspace; signal?: AbortSignal },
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
