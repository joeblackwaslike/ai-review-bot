import {
	MAX_EVIDENCE_INPUT,
	neutralizeEvidenceMarkup,
} from "../evidence-sanitize.js";

const HTML_COMMENT = /<!--[\s\S]*?(?:-->|$)/g;
const REFERENCE_DEFINITION = /^[ \t]{0,3}\[[^\]\n]*\]:.*$/gm;
const MENTION = /@(?=[\w-])/g;

/** Longest text `sanitizeText` returns, before the escaping it applies. */
export const MAX_SANITIZED_INPUT = MAX_EVIDENCE_INPUT;

/**
 * The one external-boundary sanitizer for text that came from the sandbox.
 * Removes HTML comments (so no reserved review marker survives, and nothing
 * after an unterminated one), reference-link definitions, images and links
 * that are not GitHub's, raw HTML and bidi controls, and defangs mentions.
 * Input beyond `MAX_SANITIZED_INPUT` characters is cut. Not idempotent:
 * apply it once, to raw text.
 */
export function sanitizeText(text: string): string {
	return neutralizeEvidenceMarkup(
		text
			.slice(0, MAX_SANITIZED_INPUT)
			.replace(HTML_COMMENT, "")
			.replace(REFERENCE_DEFINITION, ""),
	).replace(MENTION, "@\u200b");
}
