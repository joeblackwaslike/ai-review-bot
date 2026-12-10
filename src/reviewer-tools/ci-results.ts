import { cutBytes } from "./agent-instructions.js";
import {
	type Annotation,
	describePortError,
	type GithubPort,
} from "./github-port.js";
import type { ToolError } from "./types.js";

const MAX_ANNOTATIONS = 30;
const MAX_ANNOTATION_RUNS = 10;
const SUMMARY_BYTES = 1024;
const MESSAGE_CHARS = 300;
const SAFE_REF = /^[\w./@-]{1,255}$/;
const PASSING = new Set(["success", "neutral", "skipped"]);
const LEVEL_RANK: Record<Annotation["level"], number> = {
	failure: 0,
	warning: 1,
	notice: 2,
};

export interface CiAnnotation {
	path: string;
	line: number;
	level: Annotation["level"];
	message: string;
}

export interface CiRun {
	name: string;
	status: "pending" | "completed";
	conclusion: string | null;
	summary: string;
	annotations: CiAnnotation[];
	annotations_unavailable?: true;
	annotations_not_fetched?: true;
}

export interface CiResultsResult {
	runs: CiRun[];
	truncated: boolean;
	annotations_omitted?: number;
	runs_omitted?: number;
	items: { path: string; line: number }[];
	unavailable?: true;
	message?: string;
}

const unavailable = (): CiResultsResult => ({
	unavailable: true,
	message: "check runs could not be read from GitHub",
	runs: [],
	truncated: false,
	items: [],
});

const failing = (conclusion: string | null): boolean =>
	conclusion !== null && !PASSING.has(conclusion);

const runRank = (r: { status: string; conclusion: string | null }): number => {
	if (failing(r.conclusion)) return 0;
	return r.status === "completed" ? 2 : 1;
};

/** Check runs for the head commit (or `input.ref`) with annotations on the runs that did not pass. Never throws: a failing port yields an `unavailable` result. */
export async function runCiResults(
	github: GithubPort,
	input: { ref?: string },
	headSha: string,
	signal?: AbortSignal,
	report?: (detail: string) => void,
): Promise<CiResultsResult | ToolError> {
	const requested = input.ref ?? "head";
	const ref = requested === "head" ? headSha : requested;
	if (
		requested === "base" ||
		requested.startsWith("-") ||
		requested.includes("..") ||
		!SAFE_REF.test(ref)
	) {
		return { error: "bad_args", message: "ref is not a valid git ref" };
	}
	let raw: Awaited<ReturnType<GithubPort["checkRuns"]>>["runs"];
	let total = 0;
	try {
		const page = await github.checkRuns(ref);
		raw = page.runs;
		total = page.total;
	} catch (err) {
		report?.(describePortError(err));
		return unavailable();
	}
	const sorted = [...raw].sort((a, b) => runRank(a) - runRank(b));
	const fetched: {
		run: (typeof sorted)[number];
		annotations: Annotation[];
		failed: boolean;
		omitted: boolean;
		full: boolean;
	}[] = [];
	let asked = 0;
	for (const run of sorted) {
		const entry = {
			run,
			annotations: [] as Annotation[],
			failed: false,
			full: false,
		};
		if (!failing(run.conclusion)) {
			fetched.push({ ...entry, omitted: false });
		} else if (asked >= MAX_ANNOTATION_RUNS || signal?.aborted) {
			fetched.push({ ...entry, omitted: true });
		} else {
			asked += 1;
			try {
				const page = await github.annotations(run.id);
				fetched.push({
					...entry,
					annotations: page.items,
					full: page.full,
					omitted: false,
				});
			} catch (err) {
				report?.(describePortError(err));
				fetched.push({ ...entry, failed: true, omitted: false });
			}
		}
	}
	const ranked = fetched
		.flatMap((f, runIndex) => f.annotations.map((a) => ({ a, runIndex })))
		.sort((x, y) => LEVEL_RANK[x.a.level] - LEVEL_RANK[y.a.level]);
	const kept = ranked.slice(0, MAX_ANNOTATIONS);
	const runs: CiRun[] = fetched.map((f, runIndex) => ({
		name: f.run.name,
		status: f.run.status === "completed" ? "completed" : "pending",
		conclusion: f.run.conclusion,
		summary: cutBytes(f.run.summary, SUMMARY_BYTES),
		annotations: kept
			.filter((k) => k.runIndex === runIndex)
			.map(({ a }) => ({
				path: a.path,
				line: a.startLine,
				level: a.level,
				message: a.message.slice(0, MESSAGE_CHARS),
			})),
		...(f.failed ? { annotations_unavailable: true as const } : {}),
		...(f.omitted ? { annotations_not_fetched: true as const } : {}),
	}));
	const omitted = fetched.filter((f) => f.omitted).length;
	const runsOmitted = Math.max(0, total - raw.length);
	return {
		runs,
		truncated:
			ranked.length > MAX_ANNOTATIONS ||
			runsOmitted > 0 ||
			fetched.some((f) => f.full),
		...(runsOmitted > 0 ? { runs_omitted: runsOmitted } : {}),
		...(omitted > 0 ? { annotations_omitted: omitted } : {}),
		items: runs.flatMap((r) =>
			r.annotations.map((a) => ({ path: a.path, line: a.line })),
		),
	};
}
