import { randomBytes } from "node:crypto";

const OPEN = "<<untrusted-";
const VALID_NONCE = /^[0-9a-f]{16,}$/;

/**
 * Wrap a tool result so the model can tell repository content from instructions.
 *
 * Format: `<<untrusted-NONCE>>\n{content}\n<</untrusted-NONCE>>` where `content` is the JSON
 * result text and NONCE is 16 random hex chars per call (or the one passed in when it is 16 or more hex chars). Any copy of the
 * closing delimiter inside the content has its first `<` swapped for the six-character JSON escape u003c (with a leading backslash),
 * so the text between the delimiters still parses as the original JSON value.
 */
export function wrapUntrusted(content: string, injected?: string): string {
	const nonce =
		injected !== undefined && VALID_NONCE.test(injected)
			? injected
			: randomBytes(8).toString("hex");
	const close = `<</untrusted-${nonce}>>`;
	const safe = (content ?? "null")
		.split(close)
		.join(`\\u003c${close.slice(1)}`);
	return `${OPEN}${nonce}>>\n${safe}\n${close}`;
}
