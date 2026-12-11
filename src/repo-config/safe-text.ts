/** True for C0 and C1 control characters, including newline and tab. */
export function isControlChar(char: string): boolean {
	const code = char.charCodeAt(0);
	return code < 0x20 || (code >= 0x7f && code <= 0x9f);
}

/** The path with every character outside letters, digits, `_`, `.`, `/` and `-` removed, safe to show in a heading or tag. */
export const safePath = (value: string): string =>
	value.replace(/[^\w./-]/g, "");
