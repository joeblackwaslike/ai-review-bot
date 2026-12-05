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
	return neutralizeEvidenceMarkup(
		text
			.slice(0, MAX_SANITIZED_INPUT)
			.normalize("NFKC")
			.replace(/\p{Cf}/gu, "")
			.replace(HTML_COMMENT, "")
			.replace(REFERENCE_DEFINITION, "")
			.replace(SUGGESTION_FENCE, "$1text"),
	)
		.replace(MENTION, "@\u200b")
		.replace(REFERENCE_IMAGE, "!\u200b");
}
