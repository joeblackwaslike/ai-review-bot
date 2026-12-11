import {
	decodeBase64Utf8,
	isValidSha,
	type RepoConfigKv,
	type RepoConfigOctokit,
	resolveDefaultBranchHead,
} from "./fetch.js";

export const RULES_FILE = "REVIEW.md";
const ROOT_MAX_BYTES = 20_000;
const TOTAL_MAX_BYTES = 32_000;
const DEFAULT_DEADLINE_MS = 5_000;
const CACHE_TTL_SECONDS = 600;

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

function interpret(data: unknown): Outcome {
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
	if (typeof size === "number" && size > ROOT_MAX_BYTES)
		return { kind: "oversize" };
	const text = decodeBase64Utf8(content);
	if (text === null) return { kind: "encoding" };
	if (Buffer.byteLength(text) > ROOT_MAX_BYTES) return { kind: "oversize" };
	return { kind: "text", text };
}

function noteFor(outcome: Outcome): string | null {
	switch (outcome.kind) {
		case "oversize":
			return `${RULES_FILE} is larger than ${ROOT_MAX_BYTES} bytes and was skipped`;
		case "encoding":
			return `${RULES_FILE} is not valid UTF-8 and was skipped`;
		case "not-file":
			return `${RULES_FILE} is not a regular file and was skipped`;
		default:
			return null;
	}
}

async function loadRoot(args: {
	octokit: RepoConfigOctokit;
	owner: string;
	repo: string;
	kv: RepoConfigKv | null;
}): Promise<ReviewRules> {
	const { octokit, owner, repo, kv } = args;
	try {
		const { branch, sha } = await resolveDefaultBranchHead(
			octokit,
			owner,
			repo,
		);
		const validSha = isValidSha(sha);
		const key = validSha
			? `repo-config:${owner}/${repo}@${sha}:${RULES_FILE}`
			: null;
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
					path: RULES_FILE,
					ref: validSha ? sha : branch,
				});
				outcome = interpret(data);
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
		const note = noteFor(outcome);
		if (note) return { files: [], notes: [note] };
		if (outcome.kind !== "text" || !outcome.text.trim())
			return { files: [], notes: [] };
		return {
			files: [
				{ path: RULES_FILE, dir: "", text: outcome.text, truncated: false },
			],
			notes: [],
		};
	} catch (err) {
		const status = (err as { status?: unknown } | null)?.status;
		console.warn("review rules fetch failed", {
			owner,
			repo,
			status: typeof status === "number" ? status : undefined,
		});
		return { files: [], notes: [`${RULES_FILE} could not be read`] };
	}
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
			notes.push(`${file.path} was cut at the ${limit} byte limit for rules`);
			remaining = 0;
			continue;
		}
		notes.push(
			`${file.path} was skipped: the ${limit} byte limit for rules was reached`,
		);
	}
	return { files: kept, notes };
}

export async function fetchReviewRules(args: {
	octokit: RepoConfigOctokit;
	owner: string;
	repo: string;
	kv: RepoConfigKv | null;
	changedPaths?: readonly string[];
	deadlineMs?: number;
}): Promise<ReviewRules> {
	const { octokit, owner, repo, kv, deadlineMs = DEFAULT_DEADLINE_MS } = args;
	let timer: ReturnType<typeof setTimeout> | undefined;
	const deadline = new Promise<ReviewRules>((resolve) => {
		timer = setTimeout(
			() =>
				resolve({
					files: [],
					notes: [
						`${RULES_FILE} was not read: the ${deadlineMs} ms limit passed`,
					],
				}),
			deadlineMs,
		);
	});
	try {
		const loaded = await Promise.race([
			loadRoot({ octokit, owner, repo, kv }),
			deadline,
		]);
		const capped = capTotalBytes(loaded.files);
		return { files: capped.files, notes: [...loaded.notes, ...capped.notes] };
	} finally {
		clearTimeout(timer);
	}
}
