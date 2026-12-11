import {
	type DefaultBranchHead,
	decodeBase64Utf8,
	isValidSha,
	type RepoConfigKv,
	type RepoConfigOctokit,
	resolveDefaultBranchHead,
} from "./fetch.js";
import { isControlChar, safePath } from "./safe-text.js";

export const RULES_FILE = "REVIEW.md";
const ROOT_MAX_BYTES = 20_000;
const SUB_MAX_BYTES = 8000;
const TOTAL_MAX_BYTES = 32_000;
const DEFAULT_DEADLINE_MS = 5000;
const CACHE_TTL_SECONDS = 600;
const MAX_PATHS = 3000;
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

function parseOutcome(raw: string | null, maxBytes: number): Outcome | null {
	if (!raw) return null;
	try {
		const value = JSON.parse(raw) as { kind?: unknown; text?: unknown };
		if (typeof value.kind !== "string" || !OUTCOME_KINDS.has(value.kind))
			return null;
		if (value.kind === "text")
			return typeof value.text === "string" &&
				Buffer.byteLength(value.text) <= maxBytes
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

type Failure = "oversize" | "encoding" | "not-file" | "error";

interface FileResult {
	file?: RuleFile;
	failure?: Failure;
}

const plural = (count: number, one: string, many: string): string =>
	count === 1 ? one : many;

function rootNote(failure: Failure): string {
	switch (failure) {
		case "oversize": {
			return `${RULES_FILE} is larger than ${ROOT_MAX_BYTES} bytes and was skipped`;
		}
		case "encoding": {
			return `${RULES_FILE} is not valid UTF-8 and was skipped`;
		}
		case "not-file": {
			return `${RULES_FILE} is not a regular file and was skipped`;
		}
		default: {
			return `${RULES_FILE} could not be read`;
		}
	}
}

const SUBDIRECTORY_REASONS: readonly (readonly [Failure, string])[] = [
	["oversize", `larger than ${SUB_MAX_BYTES} bytes and skipped`],
	["encoding", "not valid UTF-8 and skipped"],
	["not-file", "not a regular file and skipped"],
];

function subdirectoryNotes(failures: readonly Failure[]): string[] {
	const lead = (count: number) =>
		`${count} subdirectory ${RULES_FILE} ${plural(count, "file", "files")}`;
	const unreadable = failures.filter((f) => f === "error").length;
	return [
		...(unreadable > 0 ? [`${lead(unreadable)} could not be read`] : []),
		...SUBDIRECTORY_REASONS.flatMap(([failure, reason]) => {
			const count = failures.filter((f) => f === failure).length;
			return count > 0
				? [`${lead(count)} ${plural(count, "was", "were")} ${reason}`]
				: [];
		}),
	];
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
				outcome = parseOutcome(await kv.get(key), maxBytes);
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
			} catch (error) {
				if ((error as { status?: number }).status !== 404) throw error;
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
		if (
			outcome.kind === "oversize" ||
			outcome.kind === "encoding" ||
			outcome.kind === "not-file"
		)
			return { failure: outcome.kind };
		if (outcome.kind !== "text" || !outcome.text.trim()) return {};
		return {
			file: {
				path,
				dir,
				text: outcome.text,
				truncated: false,
			},
		};
	} catch (error) {
		const status = (error as { status?: unknown } | null)?.status;
		console.warn("review rules fetch failed", {
			owner,
			repo,
			status: typeof status === "number" ? status : undefined,
		});
		return { failure: "error" };
	}
}

const hasControlChar = (value: string): boolean =>
	[...value].some(isControlChar);

function rankDirs(changedPaths: readonly string[]): {
	kept: string[];
	omitted: number;
} {
	const counts = new Map<string, number>();
	const tooLong = new Set<string>();
	for (const path of changedPaths.slice(0, MAX_PATHS)) {
		if (path.startsWith("/") || hasControlChar(path)) continue;
		const segments = path.split("/");
		if (segments.some((s) => s === "" || s === "." || s === "..")) continue;
		let dir = "";
		for (const segment of segments.slice(0, -1)) {
			if (SKIP_DIRS.has(segment.toLowerCase())) break;
			dir = dir ? `${dir}/${segment}` : segment;
			if (safePath(dir).length > MAX_DIR_CHARS) {
				tooLong.add(dir);
				break;
			}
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
	return {
		kept,
		omitted: Math.max(0, busiest.length - MAX_DIRS) + tooLong.size,
	};
}

/** The directories whose `REVIEW.md` a PR's changed paths call for: ancestors of changed files, minus the skip list, at most 20 busiest, shallowest first. */
export function candidateDirs(changedPaths: readonly string[]): string[] {
	return rankDirs(changedPaths).kept;
}

function cutOnCharBoundary(text: string, limit: number): string {
	const bytes = Buffer.from(text);
	let end = Math.min(limit, bytes.length);
	while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80)
		end--;
	return bytes.subarray(0, end).toString("utf8");
}

export function capTotalBytes(
	files: readonly RuleFile[],
	limit: number = TOTAL_MAX_BYTES,
): ReviewRules {
	const kept: RuleFile[] = [];
	const notes: string[] = [];
	let remaining = limit;
	let skipped = 0;
	for (const file of files) {
		const size = Buffer.byteLength(file.text);
		if (size <= remaining) {
			kept.push(file);
			remaining -= size;
			continue;
		}
		if (remaining > 0) {
			kept.push({
				...file,
				text: cutOnCharBoundary(file.text, remaining),
				truncated: true,
			});
			notes.push(
				`${file.dir ? `a subdirectory ${RULES_FILE}` : RULES_FILE} was cut at the ${limit} byte limit for rules`,
			);
			remaining = 0;
			continue;
		}
		skipped++;
	}
	if (skipped > 0)
		notes.push(
			`${skipped} ${RULES_FILE} ${plural(skipped, "file was", "files were")} skipped: the ${limit} byte limit for rules was reached`,
		);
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

export async function fetchReviewRules(args: {
	octokit: RepoConfigOctokit;
	owner: string;
	repo: string;
	kv: RepoConfigKv | null;
	changedPaths?: readonly string[] | undefined;
	deadlineMs?: number;
	head?: DefaultBranchHead;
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
			const { branch, sha } =
				args.head ?? (await resolveDefaultBranchHead(octokit, owner, repo));
			ctx = { octokit, owner, repo, kv, branch, sha };
		} catch (error) {
			const status = (error as { status?: unknown } | null)?.status;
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
	const rootFailure = done[0]?.failure;
	const notes = [
		...(rootFailure ? [rootNote(rootFailure)] : []),
		...subdirectoryNotes(
			done.slice(1).flatMap((r) => (r?.failure ? [r.failure] : [])),
		),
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
