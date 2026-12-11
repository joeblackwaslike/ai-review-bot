import {
	decodeBase64Utf8,
	isValidSha,
	type RepoConfigKv,
	type RepoConfigOctokit,
	resolveDefaultBranchHead,
} from "./fetch.js";

export const RULES_FILE = "REVIEW.md";
const ROOT_MAX_BYTES = 20_000;
const SUB_MAX_BYTES = 8_000;
const TOTAL_MAX_BYTES = 32_000;
const DEFAULT_DEADLINE_MS = 5_000;
const CACHE_TTL_SECONDS = 600;
const MAX_PATHS = 3_000;
const MAX_DIRS = 20;
const MAX_DIR_CHARS = 200;
const FETCH_CONCURRENCY = 5;
const MAX_FILE_NOTES = 5;
const MAX_NOTES = 30;
const MAX_NOTE_CHARS = 300;

export const SKIP_DIRS: ReadonlySet<string> = new Set([
	"test",
	"tests",
	"__tests__",
	"testdata",
	"fixtures",
	"__fixtures__",
	"golden",
	"corpus",
	"snapshots",
	"__snapshots__",
	"example",
	"examples",
	"sample",
	"samples",
	"demo",
	"demos",
	"generated",
	"vendor",
	"third_party",
	"third-party",
	"thirdparty",
	"node_modules",
	"bower_components",
	"external",
	"extern",
	"deps",
	"godeps",
	"pods",
	"carthage",
	"site-packages",
	"contrib",
]);

export interface RuleFile {
	path: string;
	dir: string;
	text: string;
	truncated: boolean;
}

export interface ReviewRules {
	files: RuleFile[];
	notes: string[];
}

type Outcome =
	| { kind: "missing" }
	| { kind: "text"; text: string }
	| { kind: "oversize" }
	| { kind: "encoding" }
	| { kind: "not-file" };

const OUTCOME_KINDS: ReadonlySet<string> = new Set([
	"missing",
	"text",
	"oversize",
	"encoding",
	"not-file",
]);

function parseOutcome(raw: string | null): Outcome | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as { kind?: unknown; text?: unknown };
		if (typeof value.kind !== "string" || !OUTCOME_KINDS.has(value.kind))
			return null;
		if (value.kind === "text")
			return typeof value.text === "string"
				? { kind: "text", text: value.text }
				: null;
		return { kind: value.kind } as Outcome;
	} catch {
		return null;
	}
}

function interpret(data: unknown, maxBytes: number): Outcome {
	if (
		typeof data !== "object" ||
		data === null ||
		Array.isArray(data) ||
		(data as { type?: unknown }).type !== "file" ||
		typeof (data as { content?: unknown }).content !== "string"
	) {
		return { kind: "not-file" };
	}
	const { content, size } = data as { content: string; size?: unknown };
	if (typeof size === "number" && size > maxBytes) return { kind: "oversize" };
	const text = decodeBase64Utf8(content);
	if (text === null) return { kind: "encoding" };
	if (Buffer.byteLength(text) > maxBytes) return { kind: "oversize" };
	return { kind: "text", text };
}

const safePath = (value: string): string => value.replace(/[^\w./-]/g, "");

function noteFor(
	outcome: Outcome,
	path: string,
	maxBytes: number,
): string | null {
	const shown = safePath(path);
	switch (outcome.kind) {
		case "oversize":
			return `${shown} is larger than ${maxBytes} bytes and was skipped`;
		case "encoding":
			return `${shown} is not valid UTF-8 and was skipped`;
		case "not-file":
			return `${shown} is not a regular file and was skipped`;
		default:
			return null;
	}
}

interface FileResult {
	file?: RuleFile;
	note?: string;
}

interface LoadContext {
	octokit: RepoConfigOctokit;
	owner: string;
	repo: string;
	kv: RepoConfigKv | null;
	branch: string;
	sha: string;
}

async function loadFile(
	ctx: LoadContext,
	dir: string,
	maxBytes: number,
): Promise<FileResult> {
	const { octokit, owner, repo, kv, branch, sha } = ctx;
	const path = dir ? `${dir}/${RULES_FILE}` : RULES_FILE;
	try {
		const validSha = isValidSha(sha);
		const key = validSha ? `repo-config:${owner}/${repo}@${sha}:${path}` : null;
		let outcome: Outcome | null = null;
		if (kv && key) {
			try {
				outcome = parseOutcome(await kv.get(key));
			} catch {
				console.warn("review rules cache read failed", { owner, repo });
			}
		}
		if (!outcome) {
			try {
				const { data } = await octokit.rest.repos.getContent({
					owner,
					repo,
					path,
					ref: validSha ? sha : branch,
				});
				outcome = interpret(data, maxBytes);
			} catch (err) {
				if ((err as { status?: number }).status !== 404) throw err;
				outcome = { kind: "missing" };
			}
			if (kv && key) {
				try {
					await kv.set(key, JSON.stringify(outcome), CACHE_TTL_SECONDS);
				} catch {
					console.warn("review rules cache write failed", { owner, repo });
				}
			}
		}
		const note = noteFor(outcome, path, maxBytes);
		if (note) return { note };
		if (outcome.kind !== "text" || !outcome.text.trim()) return {};
		return { file: { path, dir, text: outcome.text, truncated: false } };
	} catch (err) {
		const status = (err as { status?: unknown } | null)?.status;
		console.warn("review rules fetch failed", {
			owner,
			repo,
			path,
			status: typeof status === "number" ? status : undefined,
		});
		return { note: `${safePath(path)} could not be read` };
	}
}

const hasControlChar = (value: string): boolean =>
	[...value].some((char) => {
		const code = char.charCodeAt(0);
		return code < 0x20 || (code >= 0x7f && code <= 0x9f);
	});

function rankDirs(changedPaths: readonly string[]): {
	kept: string[];
	omitted: number;
} {
	const counts = new Map<string, number>();
	for (const path of changedPaths.slice(0, MAX_PATHS)) {
		if (path.startsWith("/") || hasControlChar(path)) continue;
		const segments = path.split("/");
		if (segments.some((s) => s === "" || s === "." || s === "..")) continue;
		let dir = "";
		for (const segment of segments.slice(0, -1)) {
			if (SKIP_DIRS.has(segment.toLowerCase())) break;
			dir = dir ? `${dir}/${segment}` : segment;
			if (dir.length > MAX_DIR_CHARS) break;
			counts.set(dir, (counts.get(dir) ?? 0) + 1);
		}
	}
	const busiest = [...counts].sort(
		([a, x], [b, y]) => y - x || (a < b ? -1 : a > b ? 1 : 0),
	);
	const depth = (dir: string) => dir.split("/").length;
	const kept = busiest
		.slice(0, MAX_DIRS)
		.map(([dir]) => dir)
		.sort((a, b) => depth(a) - depth(b) || (a < b ? -1 : a > b ? 1 : 0));
	return { kept, omitted: Math.max(0, busiest.length - MAX_DIRS) };
}

/** The directories whose `REVIEW.md` a PR's changed paths call for: ancestors of changed files, minus the skip list, at most 20 busiest, shallowest first. */
export function candidateDirs(changedPaths: readonly string[]): string[] {
	return rankDirs(changedPaths).kept;
}

export function capTotalBytes(
	files: readonly RuleFile[],
	limit: number = TOTAL_MAX_BYTES,
): ReviewRules {
	const kept: RuleFile[] = [];
	const notes: string[] = [];
	let remaining = limit;
	for (const file of files) {
		const size = Buffer.byteLength(file.text);
		if (size <= remaining) {
			kept.push(file);
			remaining -= size;
			continue;
		}
		if (remaining > 0) {
			const text = Buffer.from(file.text)
				.subarray(0, remaining)
				.toString("utf8")
				.replace(/\uFFFD+$/, "");
			kept.push({ ...file, text, truncated: true });
			notes.push(
				`${safePath(file.path)} was cut at the ${limit} byte limit for rules`,
			);
			remaining = 0;
			continue;
		}
		notes.push(
			`${safePath(file.path)} was skipped: the ${limit} byte limit for rules was reached`,
		);
	}
	return { files: kept, notes };
}

function boundNotes(notes: readonly string[]): string[] {
	const clipped = notes.map((note) => note.slice(0, MAX_NOTE_CHARS));
	if (clipped.length <= MAX_NOTES) return clipped;
	return [
		...clipped.slice(0, MAX_NOTES - 1),
		`${clipped.length - (MAX_NOTES - 1)} more notes about ${RULES_FILE} were left out`,
	];
}

function collapseFileNotes(notes: readonly string[]): string[] {
	if (notes.length <= MAX_FILE_NOTES) return [...notes];
	return [
		...notes.slice(0, MAX_FILE_NOTES),
		`${notes.length - MAX_FILE_NOTES} more ${RULES_FILE} files could not be read or were skipped`,
	];
}

const plural = (count: number, one: string, many: string): string =>
	count === 1 ? one : many;

export async function fetchReviewRules(args: {
	octokit: RepoConfigOctokit;
	owner: string;
	repo: string;
	kv: RepoConfigKv | null;
	changedPaths?: readonly string[];
	deadlineMs?: number;
}): Promise<ReviewRules> {
	const {
		octokit,
		owner,
		repo,
		kv,
		changedPaths = [],
		deadlineMs = DEFAULT_DEADLINE_MS,
	} = args;
	const { kept: dirs, omitted } = rankDirs(changedPaths);
	const targets = ["", ...dirs];
	const results: (FileResult | undefined)[] = new Array(targets.length);
	let headFailed = false;
	let cancelled = false;

	const work = (async () => {
		let ctx: LoadContext;
		try {
			const { branch, sha } = await resolveDefaultBranchHead(
				octokit,
				owner,
				repo,
			);
			ctx = { octokit, owner, repo, kv, branch, sha };
		} catch (err) {
			const status = (err as { status?: unknown } | null)?.status;
			console.warn("review rules fetch failed", {
				owner,
				repo,
				status: typeof status === "number" ? status : undefined,
			});
			headFailed = true;
			return;
		}
		let next = 0;
		const worker = async () => {
			while (!cancelled && next < targets.length) {
				const index = next++;
				const dir = targets[index] as string;
				results[index] = await loadFile(
					ctx,
					dir,
					dir ? SUB_MAX_BYTES : ROOT_MAX_BYTES,
				);
			}
		};
		await Promise.all(
			Array.from(
				{ length: Math.min(FETCH_CONCURRENCY, targets.length) },
				worker,
			),
		);
	})();

	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, deadlineMs);
	});
	try {
		await Promise.race([work, deadline]);
	} finally {
		clearTimeout(timer);
		cancelled = true;
	}

	if (headFailed)
		return { files: [], notes: [`${RULES_FILE} could not be read`] };

	const done = [...results];
	const unread = done.filter((r) => r === undefined).length;
	const files = done.flatMap((r) => (r?.file ? [r.file] : []));
	const rootNote = done[0]?.note ? [done[0].note] : [];
	const fileNotes = collapseFileNotes(
		done.slice(1).flatMap((r) => (r?.note ? [r.note] : [])),
	);
	const notes = [
		...rootNote,
		...fileNotes,
		...(omitted > 0
			? [
					`${omitted} ${plural(omitted, "directory was", "directories were")} not looked up for ${RULES_FILE}`,
				]
			: []),
		...(unread > 0
			? [
					`${unread} ${RULES_FILE} ${plural(unread, "file was", "files were")} not read: the ${deadlineMs} ms limit passed`,
				]
			: []),
	];
	const capped = capTotalBytes(files);
	return {
		files: capped.files,
		notes: boundNotes([...notes, ...capped.notes]),
	};
}
