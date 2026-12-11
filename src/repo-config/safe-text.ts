/** True for C0 and C1 control characters, including newline and tab. */
export function isControlChar(char: string): boolean {
	const code = char.charCodeAt(0);
	return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

const PATH_CHAR = /^[\w./-]$/;
const encoder = new TextEncoder();

/** The path with every character outside letters, digits, `_`, `.`, `/` and `-` percent-encoded as UTF-8 bytes (`%XX`), so it is safe in a heading or tag and keeps its scope. */
export const safePath = (value: string): string =>
	Array.from(value)
		.map((char) =>
			PATH_CHAR.test(char)
				? char
				: Array.from(
						encoder.encode(char),
						(byte) => `%${byte.toString(16).toUpperCase().padStart(2, "0")}`,
					).join(""),
		)
		.join("");
