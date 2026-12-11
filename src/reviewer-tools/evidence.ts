import type { CallLedger } from "./ledger.js";
import { normalizeRepoPath } from "./paths.js";
import { TOOL_NAMES } from "./tool-set.js";
import type { Ref } from "./types.js";

export interface EvidenceCite {
	path: string;
	line: number;
	endLine?: number;
}

export interface ParsedEvidence {
	tool: string;
	args: string;
	ref: Ref;
	cites: EvidenceCite[];
}

export interface CheckedEvidence {
	evidence: string;
	verified: boolean | "free_text";
}

const MAX_LINE_LENGTH = 500;
const UNVERIFIED = "unverified: citation not found in call";
export const UNVERIFIED_LEAD = /^\s*unverified:/i;
const TOOL_CALL = new RegExp(`(?<![.\\w])(${TOOL_NAMES.join("|")})\\s*\\(`);
const CITATION_TAIL = /\)\s*:\s*.+:L?\d/;
const REF_ARG = /,\s*(?:head|base)\s*\)\s*:/;
const PRIMARY_ARG: Record<string, string> = {
	read_file: "path",
	symbols_overview: "path",
	search: "pattern",
	find_symbol: "name",
	find_references: "name",
};
const REFLESS_TOOLS: ReadonlySet<string> = new Set([
	"moved_code",
	"agent_instructions",
	"ci_results",
	"linked_work_item",
]);
const TOOL_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const POSITIVE_INT = /^[1-9][0-9]{0,8}$/;

function isRef(value: string): value is Ref {
	return value === "base" || value === "head";
}

function scanGroup(text: string, open: number): number {
	let depth = 0;
	let quote: string | undefined;
	for (let i = open; i < text.length; i++) {
		const ch = text[i];
		if (quote !== undefined) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = undefined;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === "(") {
			depth++;
		} else if (ch === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function splitTopLevel(text: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let quote: string | undefined;
	let start = 0;
	for (let i = 0; i < text.length; i++) {
		const ch = text[i];
		if (quote !== undefined) {
			if (ch === "\\") i++;
			else if (ch === quote) quote = undefined;
		} else if (ch === '"' || ch === "'") {
			quote = ch;
		} else if (ch === "(") {
			depth++;
		} else if (ch === ")") {
			depth--;
		} else if (ch === "," && depth === 0) {
			parts.push(text.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(text.slice(start));
	return parts;
}

function parseCite(text: string): EvidenceCite | undefined {
	const colon = text.lastIndexOf(":");
	if (colon <= 0) return undefined;
	const path = text.slice(0, colon);
	const [first, last, ...extra] = text.slice(colon + 1).split("-");
	if (extra.length > 0 || first === undefined || !POSITIVE_INT.test(first)) {
		return undefined;
	}
	const line = Number(first);
	if (last === undefined) return { path, line };
	if (!POSITIVE_INT.test(last) || Number(last) < line) return undefined;
	return { path, line, endLine: Number(last) };
}

/**
 * Parse one evidence line of the grammar `<tool>(<args>, <ref>): <path>:<line>[, ...]`.
 * Returns undefined for anything else, including lines over 500 characters. Never throws.
 */
export function parseEvidence(line: string): ParsedEvidence | undefined {
	const text = line.trim();
	if (text.length === 0 || text.length > MAX_LINE_LENGTH) return undefined;
	const open = text.indexOf("(");
	if (open <= 0) return undefined;
	const tool = text.slice(0, open);
	if (!TOOL_NAME.test(tool)) return undefined;
	const close = scanGroup(text, open);
	if (close < 0) return undefined;
	const refless = REFLESS_TOOLS.has(tool);
	const inner = text.slice(open + 1, close);
	const callArgs = inner.trim() === "" ? [] : splitTopLevel(inner);
	const last = callArgs.at(-1)?.trim() ?? "";
	let ref: Ref = "head";
	if (isRef(last)) {
		ref = last;
		callArgs.pop();
	} else if (!refless) {
		return undefined;
	}
	if (!refless && callArgs.length === 0) return undefined;
	const tail = text.slice(close + 1);
	if (!tail.startsWith(":")) return undefined;
	const cites: EvidenceCite[] = [];
	for (const piece of tail.slice(1).split(",")) {
		const cite = parseCite(piece.trim());
		if (cite === undefined) return undefined;
		cites.push(cite);
	}
	return { tool, args: callArgs.join(",").trim(), ref, cites };
}

function covers(
	cite: EvidenceCite,
	returned: Array<{ path: string; line?: number | undefined }>,
): boolean {
	const end = cite.endLine ?? cite.line;
	const normalized = normalizeRepoPath(cite.path);
	const citedPath = "ok" in normalized ? normalized.path : cite.path;
	const seen = new Set<number>();
	for (const item of returned) {
		if (
			item.path === citedPath &&
			item.line !== undefined &&
			item.line >= cite.line &&
			item.line <= end
		) {
			seen.add(item.line);
		}
	}
	return seen.size === end - cite.line + 1;
}

function unquote(args: string): string {
	const first = args[0];
	if (
		args.length < 2 ||
		(first !== '"' && first !== "'") ||
		!args.endsWith(first)
	) {
		return args;
	}
	return args.slice(1, -1).replaceAll(/\\(["'\\])/g, "$1");
}

function samePath(a: string, b: string): boolean {
	const left = normalizeRepoPath(a);
	const right = normalizeRepoPath(b);
	return "ok" in left && "ok" in right ? left.path === right.path : a === b;
}

function argsMatch(tool: string, args: string, input: unknown): boolean {
	if (typeof input !== "object" || input === null) return false;
	const key = PRIMARY_ARG[tool];
	if (key === undefined) return false;
	const actual = (input as Record<string, unknown>)[key];
	if (typeof actual !== "string") return false;
	const cited = unquote((splitTopLevel(args)[0] ?? "").trim());
	return key === "path" ? samePath(actual, cited) : actual === cited;
}

/**
 * Check an evidence line against the ledger entry named by the finding's call id. A line that
 * does not parse is free text and stays as written. A parsed line stays only when the call
 * exists, its tool and ref match the line, and every cite appears among the items it returned;
 * otherwise it is replaced with an unverified note. Never throws.
 */
export function checkEvidence(
	line: string,
	callId: string | undefined,
	ledger: CallLedger,
): CheckedEvidence {
	const parsed = parseEvidence(line);
	if (parsed === undefined) {
		return TOOL_CALL.test(line) &&
			(REF_ARG.test(line) || CITATION_TAIL.test(line))
			? { evidence: UNVERIFIED, verified: false }
			: { evidence: line, verified: "free_text" };
	}
	const entry = callId === undefined ? undefined : ledger.get(callId);
	const input = entry?.input;
	const entryRef =
		typeof input === "object" && input !== null && "ref" in input
			? (input as { ref: unknown }).ref
			: undefined;
	const refless = REFLESS_TOOLS.has(parsed.tool);
	const ok =
		entry !== undefined &&
		entry.tool === parsed.tool &&
		(refless || entryRef === parsed.ref) &&
		(refless || argsMatch(parsed.tool, parsed.args, input)) &&
		parsed.cites.every((cite) => covers(cite, entry.returned));
	return ok
		? { evidence: line, verified: true }
		: { evidence: UNVERIFIED, verified: false };
}
