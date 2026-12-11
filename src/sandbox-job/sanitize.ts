import {
	MAX_EVIDENCE_INPUT,
	neutralizeEvidenceMarkup,
} from "../evidence-sanitize.js";

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const CONTAINER = String.raw`(?:[ \t>]|[-*+](?=[ \t])|\d+[.)](?=[ \t]))*`;
const REFERENCE_DEFINITION = new RegExp(
	String.raw`^${CONTAINER}\[[^\]\n]*\]:.*$`,
	"gm",
);
const SUGGESTION_FENCE = new RegExp(
	String.raw`^(${CONTAINER}(?:\x60{3,}|~{3,})[ \t]*)suggestion`,
	"gim",
);
const REFERENCE_IMAGE = /!(?=\[)/g;
const MENTION = /@(?=[\w-])/g;
const CONTROLS = /[^\P{Cc}\n\t]/gu;
const INVISIBLES = /[\u3164\u2800\u115f\u1160\u17b4\u17b5\uffa0]/g;
const BRACKET_RUN = /(\\*)([[\]])/g;
const ISSUE_NUMBER = /#(?=\d)/g;
const GH_REFERENCE = /\bgh-(?=\d)/gi;
const HEX_SHA = /\b[0-9a-f]{7,40}\b/gi;
const FENCE_LINE = new RegExp(String.raw`^(${CONTAINER})(\x60{3,}|~{3,})(.*)$`);

/**
 * Turns an opening code fence that never closes into plain text, so the
 * markers and footer a caller writes after the text cannot be swallowed into
 * a code block. Closed fences are left alone. Only ever shortens the text, so
 * it is idempotent and safe to apply again after a length cap.
 */
export function unfenceUnclosed(text: string): string {
	const next = unfenceOnce(text);
	return next === text ? defangSuggestionFences(text) : unfenceUnclosed(next);
}

function unfenceOnce(text: string): string {
	const lines = text.split("\n");
	let open: { index: number; char: string; length: number } | null = null;
	lines.forEach((line, index) => {
		const match = FENCE_LINE.exec(line);
		if (!match) return;
		const [, , fence = "", rest = ""] = match;
		const char = fence[0] ?? "";
		if (open) {
			if (
				char === open.char &&
				fence.length >= open.length &&
				rest.trim() === ""
			) {
				open = null;
			}
			return;
		}
		if (char === "`" && rest.includes("`")) return;
		open = { index, char, length: fence.length };
	});
	if (!open) return text;
	const { index } = open;
	lines[index] = (lines[index] ?? "").replace(
		new RegExp(String.raw`^(${CONTAINER})(?:\x60{3,}|~{3,})`),
		"$1",
	);
	return lines.join("\n");
}

/** Replaces `suggestion` in the info string of any fence, so no Commit suggestion button can render. Run it last: earlier rewrites can assemble a fence. */
export function defangSuggestionFences(text: string): string {
	return text.replaceAll(SUGGESTION_FENCE, "$1text");
}

/** Longest text `sanitizeText` returns, before the escaping it applies. */
export const MAX_SANITIZED_INPUT = MAX_EVIDENCE_INPUT;

/**
 * The one external-boundary sanitizer for text that came from the sandbox.
 * Normalizes to NFKC and drops format characters first, so fullwidth and
 * zero-width spellings cannot hide a construct. Removes HTML comments (so no
 * reserved review marker survives, and nothing after an unterminated one),
 * reference-link definitions at any quote, list or indent depth, images and
 * links that are not GitHub's, and raw HTML. Defangs mentions, `suggestion`
 * fences (no Commit suggestion button) and the `![` that starts a reference
 * image. Callers must not emit reference definitions of their own around it.
 * Input beyond `MAX_SANITIZED_INPUT` characters is cut. Not idempotent:
 * apply it once, to raw text.
 */
export function sanitizeText(text: string): string {
	const unfenced = unfenceUnclosed(
		neutralizeEvidenceMarkup(
			text
				.slice(0, MAX_SANITIZED_INPUT)
				.replaceAll(/\p{Cs}/gu, "")
				.normalize("NFKC")
				.replaceAll(/\p{Cf}/gu, "")
				.replaceAll(CONTROLS, "")
				.replaceAll(INVISIBLES, "")
				.replaceAll(HTML_COMMENT, "")
				.replaceAll(REFERENCE_DEFINITION, "")
				.replaceAll(SUGGESTION_FENCE, "$1text"),
		),
	);
	return defangSuggestionFences(
		unfenced
			.replaceAll(MENTION, "@\u200b")
			.replaceAll(ISSUE_NUMBER, "#\u200b")
			.replaceAll(GH_REFERENCE, (m) => `${m}\u200b`)
			.replaceAll(HEX_SHA, (m) => m.replaceAll(/.{6}/g, "$&\u200b"))
			.replaceAll(REFERENCE_IMAGE, "!\u200b")
			.replaceAll(
				BRACKET_RUN,
				(_, slashes: string, bracket: string) =>
					`${slashes}${slashes}\\${bracket}`,
			),
	);
}
