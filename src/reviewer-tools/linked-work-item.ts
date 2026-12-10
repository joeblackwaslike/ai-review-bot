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
}

export interface LinkedWorkItemResult {
	work_items: WorkItem[];
	truncated: boolean;
	items: { path: string }[];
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

async function specItem(
	blobs: BlobReader,
	path: string,
	signal: AbortSignal | undefined,
): Promise<WorkItem | undefined> {
	const normalized = normalizeRepoPath(path);
	if (!("ok" in normalized)) return undefined;
	const blob = await blobs.read("base", normalized.path, signal);
	if (blob.kind !== "text") return undefined;
	const heading = /^#[ \t]+(.+)$/m.exec(blob.text);
	return toWorkItem({
		kind: "spec",
		ref: normalized.path,
		title: heading?.[1]?.trim() ?? normalized.path,
		body: blob.text,
		labels: [],
	});
}

/** The issue, bead or spec the PR says it implements, at most three, in source order. Never throws: a failing GitHub read marks the result `unavailable` and keeps the local sources. */
export async function runLinkedWorkItem(
	deps: LinkedWorkItemDeps,
): Promise<LinkedWorkItemResult> {
	const { github, pr, blobs, signal, report } = deps;
	const items: WorkItem[] = [];
	let githubFailed = false;
	let overflow = false;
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

	try {
		for (const issue of await github.closingIssues()) push(toWorkItem(issue));
	} catch (err) {
		githubFailed = true;
		report?.(describePortError(err));
	}

	const refs = unique(
		[...pr.body.matchAll(CLOSING_KEYWORD)].map((m) => `#${m[1]}`),
	)
		.filter((ref) => !seen.has(ref))
		.slice(0, MAX_REFS);
	for (const ref of refs) {
		if (signal?.aborted) break;
		if (items.length >= MAX_ITEMS) {
			overflow = true;
			break;
		}
		try {
			const issue = await github.issue(ref);
			if (issue) push(toWorkItem(issue));
		} catch (err) {
			githubFailed = true;
			report?.(describePortError(err));
		}
	}

	for (const path of unique(pr.body.match(SPEC_PATH) ?? []).slice(0, 5)) {
		push(await specItem(blobs, path, signal).catch(() => undefined));
	}

	const text = `${pr.title}\n${pr.body}\n${pr.branch}`;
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
		items: items.filter((i) => i.kind === "spec").map((i) => ({ path: i.ref })),
		...(githubFailed
			? {
					unavailable: true as const,
					message: "GitHub issues could not be read; local sources only",
				}
			: {}),
	};
}
