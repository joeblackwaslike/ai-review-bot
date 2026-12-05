import { type Finding, FindingsFileSchema } from "./protocol.js";
import { sanitizeText, unfenceUnclosed } from "./sanitize.js";

/** The sandbox output cannot be used and the run must fall back. */
export class RunRejectedError extends Error {
	constructor(message: string) {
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
		throw new RunRejectedError("findings file exceeds the size cap");
	}
	try {
		return JSON.parse(raw);
	} catch {
		throw new RunRejectedError("findings file is not valid JSON");
	}
}

function capText(text: string, max: number): string {
	const cut = text.slice(0, max);
	const last = cut.charCodeAt(cut.length - 1);
	return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

function anchored(finding: Finding, trusted: TrustedDiff): boolean {
	if (finding.path === null && finding.line === null) return true;
	if (finding.path === null || finding.line === null) return false;
	return (
		trusted.files.includes(finding.path) &&
		trusted.diffLines.get(finding.path)?.has(finding.line) === true
	);
}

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
		throw new RunRejectedError("findings file failed the schema");
	}
	const submitted = parsed.data.findings;
	const accepted: Finding[] = [];
	const seen = new Set<string>();
	for (const finding of submitted) {
		if (accepted.length >= limits.maxFindings) break;
		if (!anchored(finding, trusted)) continue;
		const text = unfenceUnclosed(
			capText(
				sanitizeText(finding.text.slice(0, limits.maxTextChars)).trim(),
				limits.maxTextChars,
			),
		).trim();
		if (text === "") continue;
		const key = JSON.stringify([finding.path, finding.line, text]);
		if (seen.has(key)) continue;
		seen.add(key);
		accepted.push({ ...finding, text });
	}
	if (submitted.length > 0 && accepted.length === 0) {
		throw new RunRejectedError("every finding was rejected");
	}
	return { accepted, rejected: submitted.length - accepted.length };
}
