import { cutBytes } from "./agent-instructions.js";
import {
	describePortError,
	type GithubPort,
	type IssueKind,
	type IssueSummary,
	type PrInfo,
} from "./github-port.js";
import { normalizeRepoPath } from "./paths.js";
import type { BlobReader } from "./types.js";

const MAX_ITEMS = 3;
const MAX_REFS = 5;
const MAX_SPEC_PATHS = 5;
const MAX_SCAN_BYTES = 16 * 1024;
const MAX_TITLE_BYTES = 1024;
const BODY_BYTES = 6 * 1024;
const MAX_CRITERIA = 20;
const CRITERION_CHARS = 300;
const CLOSING_KEYWORD =
	/\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\b:?[ \t]+#(\d{1,9})\b/gi;
const BEADS_ID =
	/(?<![\w-])[a-z][a-z0-9]*(?:-[a-z][a-z0-9]*)+-(?=[a-z0-9.]*\d)(?:[a-z0-9]{2,8}(?:\.\d+)+|[a-z0-9]{3,8})(?!\w)/g;
const SPEC_PATH =
	/(?<![\w./-])(?:[\w.-]+\/)*(?:specs?|plans?)\/(?:[\w.-]+\/)*[\w.-]+\.md(?![\w])/g;
const TASK_ITEM = /^[ \t]*[-*][ \t]+\[([ xX])\][ \t]+(.+)$/gm;

export interface AcceptanceCriterion {
	text: string;
	done: boolean;
}

export interface WorkItem {
	kind: IssueKind;
	ref: string;
	title: string;
	body: string;
	labels: string[];
	acceptance: AcceptanceCriterion[];
	truncated?: true;
	side?: "base" | "head";
}

export interface LinkedWorkItemResult {
	work_items: WorkItem[];
	truncated: boolean;
	skipped: { path: string; reason: string }[];
	notes: string[];
	closing_issues_omitted?: number;
	items: { path: string; line: number; end: number }[];
	unavailable?: true;
	message?: string;
}

export interface LinkedWorkItemDeps {
	github: GithubPort;
	pr: PrInfo;
	blobs: BlobReader;
	signal?: AbortSignal;
	report?: (detail: string) => void;
}

function acceptance(body: string): AcceptanceCriterion[] {
	return [...body.matchAll(TASK_ITEM)].slice(0, MAX_CRITERIA).map((m) => ({
		text: (m[2] ?? "").trim().slice(0, CRITERION_CHARS),
		done: m[1] !== " ",
	}));
}

function toWorkItem(issue: IssueSummary): WorkItem {
	const body = cutBytes(issue.body, BODY_BYTES);
	return {
		kind: issue.kind,
		ref: issue.ref,
		title: issue.title,
		body,
		labels: issue.labels,
		acceptance: acceptance(body),
		...(body.length < issue.body.length ? { truncated: true as const } : {}),
	};
}

const unique = <T>(values: Iterable<T>): T[] => [...new Set(values)];

interface SpecSkip {
	path: string;
	reason: string;
}

async function specItem(
	blobs: BlobReader,
	path: string,
	signal: AbortSignal | undefined,
	report: ((detail: string) => void) | undefined,
): Promise<WorkItem | SpecSkip> {
	const normalized = normalizeRepoPath(path);
	if (!("ok" in normalized)) return { path, reason: "bad_path" };
	try {
		let side: "base" | "head" = "base";
		let blob = await blobs.read("base", normalized.path, signal);
		if (blob.kind === "missing") {
			side = "head";
			blob = await blobs.read("head", normalized.path, signal);
		}
		if (blob.kind === "missing") {
			return { path: normalized.path, reason: "not_found" };
		}
		if (blob.kind !== "text") {
			return { path: normalized.path, reason: blob.kind };
		}
		const heading = /^#[ \t]+(.+)$/m.exec(blob.text);
		return {
			...toWorkItem({
				kind: "spec",
				ref: normalized.path,
				title: heading?.[1]?.trim() ?? normalized.path,
				body: blob.text,
				labels: [],
			}),
			side,
		};
	} catch (error) {
		if (signal?.aborted) throw error;
		report?.(describePortError(error));
		return { path: normalized.path, reason: "unreadable" };
	}
}

const isMissing = (err: unknown): boolean => {
	const status = (err as { status?: unknown } | null)?.status;
	return status === 404 || status === 410;
};

/** The issue, bead or spec the PR says it implements, at most three, in source order. A failing GitHub read marks the result `unavailable` and keeps the local sources; only an abort throws. */
export async function runLinkedWorkItem(
	deps: LinkedWorkItemDeps,
): Promise<LinkedWorkItemResult> {
	const { github, pr, blobs, signal, report } = deps;
	const items: WorkItem[] = [];
	const skipped: SpecSkip[] = [];
	const notes: string[] = [];
	let githubFailed = false;
	let overflow = false;
	let closingOmitted = 0;
	const seen = new Set<string>();
	const push = (item: WorkItem | undefined): void => {
		if (item === undefined || seen.has(item.ref)) return;
		if (items.length >= MAX_ITEMS) {
			overflow = true;
			return;
		}
		seen.add(item.ref);
		items.push(item);
	};

	const body = cutBytes(pr.body, MAX_SCAN_BYTES);
	if (body.length < pr.body.length) overflow = true;

	try {
		const closing = await github.closingIssues();
		for (const issue of closing.issues) push(toWorkItem(issue));
		closingOmitted = closing.omitted;
		if (closing.truncated) overflow = true;
	} catch (error) {
		githubFailed = true;
		report?.(describePortError(error));
	}

	const wanted = unique(
		[...body.matchAll(CLOSING_KEYWORD)].map((m) => `#${m[1]}`),
	).filter((ref) => !seen.has(ref));
	if (wanted.length > MAX_REFS) overflow = true;
	for (const ref of wanted.slice(0, MAX_REFS)) {
		if (signal?.aborted) {
			overflow = true;
			break;
		}
		if (items.length >= MAX_ITEMS) {
			overflow = true;
			break;
		}
		try {
			const issue = await github.issue(ref);
			if (issue) push(toWorkItem(issue));
		} catch (error) {
			if (isMissing(error)) {
				if (!notes.includes("ref_not_found")) notes.push("ref_not_found");
			} else {
				githubFailed = true;
				report?.(describePortError(error));
			}
		}
	}

	const paths = unique(body.match(SPEC_PATH) ?? []);
	if (paths.length > MAX_SPEC_PATHS) overflow = true;
	for (const path of paths.slice(0, MAX_SPEC_PATHS)) {
		if (items.length >= MAX_ITEMS) {
			overflow = true;
			break;
		}
		const found = await specItem(blobs, path, signal, report);
		if ("reason" in found) skipped.push(found);
		else push(found);
	}

	const title = cutBytes(pr.title, MAX_TITLE_BYTES);
	if (title.length < pr.title.length) overflow = true;
	const text = `${title}\n${body}\n${cutBytes(pr.branch, MAX_TITLE_BYTES)}`;
	for (const id of unique(text.match(BEADS_ID) ?? [])) {
		push({
			kind: "beads",
			ref: id,
			title: "",
			body: "",
			labels: [],
			acceptance: [],
		});
	}

	return {
		work_items: items,
		truncated: overflow,
		skipped,
		notes,
		items: items
			.filter((i) => i.kind === "spec")
			.map((i) => ({
				path: i.ref,
				line: 1,
				end: i.body.replace(/\n$/, "").split("\n").length,
			})),
		...(closingOmitted > 0 ? { closing_issues_omitted: closingOmitted } : {}),
		...(githubFailed
			? {
					unavailable: true as const,
					message: "GitHub issues could not be read; local sources only",
				}
			: {}),
	};
}
