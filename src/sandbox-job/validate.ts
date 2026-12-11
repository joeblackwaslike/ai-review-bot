import { type Finding, FindingsFileSchema } from "./protocol.js";
import {
	defangSuggestionFences,
	sanitizeText,
	unfenceUnclosed,
} from "./sanitize.js";

export interface RejectionCounts {
	offPrPath: number;
	offDiffLine: number;
	halfAnchored: number;
	emptyText: number;
	duplicate: number;
	overCap: number;
}

/** Why a run was refused, in terms that cannot carry sandbox-written text: a reason code, per-reason counts, and schema issue paths with their codes. */
export interface RejectionDiagnostics {
	reason:
		| "oversize"
		| "not-json"
		| "schema"
		| "every-finding-rejected"
		| "all-agents-failed";
	counts?: RejectionCounts;
	schemaIssues?: { path: string; code: string }[];
}

/** The sandbox output cannot be used and the run must fall back. `diagnostics` is safe to log and store. */
export class RunRejectedError extends Error {
	constructor(
		message: string,
		readonly diagnostics: RejectionDiagnostics,
	) {
		super(message);
		this.name = "RunRejectedError";
	}
}

export interface Limits {
	maxBytes: number;
	maxFindings: number;
	maxTextChars: number;
}

export const DEFAULT_LIMITS: Limits = {
	maxBytes: 512_000,
	maxFindings: 50,
	maxTextChars: 2000,
};

/** What the orchestrator knows to be true about the PR, fetched outside the sandbox. */
export interface TrustedDiff {
	files: string[];
	diffLines: Map<string, Set<number>>;
}

/** Parses raw `findings.json` bytes, refusing input over `limits.maxBytes` before parsing. */
export function parseFindingsJson(raw: string, limits: Limits): unknown {
	if (Buffer.byteLength(raw) > limits.maxBytes) {
		throw new RunRejectedError("findings file exceeds the size cap", {
			reason: "oversize",
		});
	}
	try {
		return JSON.parse(raw);
	} catch {
		throw new RunRejectedError("findings file is not valid JSON", {
			reason: "not-json",
		});
	}
}

function capText(text: string, max: number): string {
	const cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	return last >= 0xd8_00 && last <= 0xdb_ff ? cut.slice(0, -1) : cut;
}

const SCHEMA_FIELDS: ReadonlySet<string> = new Set([
	"findings",
	"path",
	"line",
	"severity",
	"text",
	"agent",
	"advisory",
	"run",
	"model",
	"droppedFindings",
	"agents",
	"skill",
	"attempt",
	"status",
	"durationMs",
	"inputTokens",
	"outputTokens",
	"usageByModel",
	"promptTokens",
	"cachedPromptTokens",
	"completionTokens",
]);

const safeSegment = (segment: PropertyKey): string =>
	typeof segment === "number"
		? String(segment)
		: typeof segment === "string" && SCHEMA_FIELDS.has(segment)
			? segment
			: "*";

function anchorFailure(
	finding: Finding,
	trusted: TrustedDiff,
): keyof RejectionCounts | null {
	if (finding.path === null && finding.line === null) return null;
	if (finding.path === null || finding.line === null) return "halfAnchored";
	if (!trusted.files.includes(finding.path)) return "offPrPath";
	return trusted.diffLines.get(finding.path)?.has(finding.line) === true
		? null
		: "offDiffLine";
}

const allAgentsFailed = (
	agents: { skill: string; status: string }[],
): boolean => {
	if (agents.length === 0) return false;
	const finished = new Set(
		agents.filter((a) => a.status === "ok").map((a) => a.skill),
	);
	return finished.size === 0;
};

/**
 * Checks hostile sandbox output against the orchestrator's own view of the PR.
 * Findings with a path outside the PR or a line off the RIGHT side of the
 * diff are dropped and counted, as are findings whose sanitized text is empty,
 * duplicates (same path, line and text) and findings past the count cap; accepted
 * text is sanitized and capped. Throws `RunRejectedError` when the file fails
 * its schema or when findings were submitted and none survive, so an emptied
 * run is never reported clean. Returns only findings: no other field of the
 * file reaches the caller.
 */
export function validateFindings(
	file: unknown,
	trusted: TrustedDiff,
	limits: Limits,
): { accepted: Finding[]; rejected: number } {
	const parsed = FindingsFileSchema.safeParse(file);
	if (!parsed.success) {
		throw new RunRejectedError("findings file failed the schema", {
			reason: "schema",
			schemaIssues: parsed.error.issues.slice(0, 20).map((issue) => ({
				path: issue.path.map(safeSegment).join("."),
				code: issue.code,
			})),
		});
	}
	const submitted = parsed.data.findings;
	if (submitted.length === 0 && allAgentsFailed(parsed.data.run.agents)) {
		throw new RunRejectedError(
			"every agent failed and no findings were returned",
			{
				reason: "all-agents-failed",
			},
		);
	}
	const counts: RejectionCounts = {
		offPrPath: 0,
		offDiffLine: 0,
		halfAnchored: 0,
		emptyText: 0,
		duplicate: 0,
		overCap: 0,
	};
	const accepted: Finding[] = [];
	const seen = new Set<string>();
	for (const [index, finding] of submitted.entries()) {
		if (accepted.length >= limits.maxFindings) {
			counts.overCap = submitted.length - index;
			break;
		}
		const failure = anchorFailure(finding, trusted);
		if (failure) {
			counts[failure]++;
			continue;
		}
		const text = defangSuggestionFences(
			unfenceUnclosed(
				capText(
					sanitizeText(finding.text.slice(0, limits.maxTextChars)).trim(),
					limits.maxTextChars,
				),
			),
		).trim();
		if (text === "") {
			counts.emptyText++;
			continue;
		}
		const key = JSON.stringify([finding.path, finding.line, text]);
		if (seen.has(key)) {
			counts.duplicate++;
			continue;
		}
		seen.add(key);
		accepted.push({ ...finding, text });
	}
	if (submitted.length > 0 && accepted.length === 0) {
		throw new RunRejectedError(
			`every finding was rejected (${Object.entries(counts)
				.map(([name, n]) => `${name}=${n}`)
				.join(", ")})`,
			{ reason: "every-finding-rejected", counts },
		);
	}
	return { accepted, rejected: submitted.length - accepted.length };
}
