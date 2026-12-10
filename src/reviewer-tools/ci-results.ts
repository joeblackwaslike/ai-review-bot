import { cutBytes } from "./agent-instructions.js";
import type { Annotation, GithubPort } from "./github-port.js";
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
}

export interface CiResultsResult {
	runs: CiRun[];
	truncated: boolean;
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
): Promise<CiResultsResult | ToolError> {
	const ref = input.ref ?? headSha;
	if (!SAFE_REF.test(ref)) {
		return { error: "bad_args", message: "ref is not a valid git ref" };
	}
	let raw: Awaited<ReturnType<GithubPort["checkRuns"]>>;
	try {
		raw = await github.checkRuns(ref);
	} catch {
		return unavailable();
	}
	const sorted = [...raw].sort((a, b) => runRank(a) - runRank(b));
	const fetched = await Promise.all(
		sorted.map(async (r, index) => {
			if (!failing(r.conclusion) || index >= MAX_ANNOTATION_RUNS) {
				return { run: r, annotations: [] as Annotation[], failed: false };
			}
			try {
				return {
					run: r,
					annotations: await github.annotations(r.id),
					failed: false,
				};
			} catch {
				return { run: r, annotations: [] as Annotation[], failed: true };
			}
		}),
	);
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
	}));
	return {
		runs,
		truncated: ranked.length > MAX_ANNOTATIONS,
		items: runs.flatMap((r) =>
			r.annotations.map((a) => ({ path: a.path, line: a.line })),
		),
	};
}
