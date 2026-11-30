import { randomBytes } from "node:crypto";

const OPEN = "<<untrusted-";

/**
 * Wrap a tool result so the model can tell repository content from instructions.
 *
 * Format: `<<untrusted-NONCE>>\n{content}\n<</untrusted-NONCE>>` where `content` is the JSON
 * result text and NONCE is 16 random hex chars per call (or the one passed in). Any copy of the
 * closing delimiter inside the content has its first `<` swapped for the six-character JSON escape u003c (with a leading backslash),
 * so the text between the delimiters still parses as the original JSON value.
 */
export function wrapUntrusted(
	content: string,
	nonce: string = randomBytes(8).toString("hex"),
): string {
	const close = `<</untrusted-${nonce}>>`;
	const safe = content.split(close).join(`\\u003c${close.slice(1)}`);
	return `${OPEN}${nonce}>>\n${safe}\n${close}`;
}
