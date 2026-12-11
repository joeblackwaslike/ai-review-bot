const BARE_URL = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|xmpp:)[^\s)\]>]+/gi;

export const MAX_EVIDENCE_INPUT = 2000;

function isGithub(url: string): boolean {
	try {
		const parsed = new URL(url);
		return (
			(parsed.protocol === "https:" || parsed.protocol === "http:") &&
			parsed.username === "" &&
			parsed.password === "" &&
			parsed.hostname.toLowerCase() === "github.com"
		);
	} catch {
		return false;
	}
}

function labelEnd(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "[") {
			depth++;
			if (depth > 2) return -1;
		} else if (text[i] === "]") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

function destinationEnd(text: string, open: number): number {
	let depth = 0;
	for (let i = open; i < text.length; i++) {
		if (text[i] === "(") {
			depth++;
			if (depth > 2) return -1;
		} else if (text[i] === ")") {
			depth--;
			if (depth === 0) return i;
		}
	}
	return -1;
}

/**
 * Replace every markdown link (or, with `image`, every image) in `text` with `replace(label)`.
 * Labels and destinations allow one nesting level; an unbalanced construct is left as written.
 */
export function rewriteMarkdown(
	text: string,
	image: boolean,
	replace: (label: string) => string,
): string {
	let out = "";
	let i = 0;
	while (i < text.length) {
		const bang = text[i] === "!";
		const open = bang ? i + 1 : i;
		if (text[open] === "[" && bang === image) {
			const close = labelEnd(text, open);
			if (close > 0 && text[close + 1] === "(") {
				const end = destinationEnd(text, close + 1);
				if (end > 0) {
					out += replace(text.slice(open + 1, close));
					i = end + 1;
					continue;
				}
			}
		}
		out += text[i];
		i++;
	}
	return out;
}

/**
 * Neutralize model-written markdown in a posted evidence line: images and every URL that is
 * not an http(s) github.com one are removed, every markdown link (github.com ones included)
 * keeps only its text, and `&` and `<` are escaped so raw HTML cannot form. The caller must also
 * escape `[` and `]` so reference-style links and images cannot render. Markers are
 * bracket-free for that reason.
 *
 * Evidence is model-controlled and unbounded, so the input is cut to MAX_EVIDENCE_INPUT
 * UTF-16 code units (at a code point boundary) before any scanning. The scanners are linear
 * in the input: labels and destinations allow one nesting level and give up at the next.
 */
export function neutralizeEvidenceMarkup(text: string): string {
	let bounded = text.slice(0, MAX_EVIDENCE_INPUT);
	const last = bounded.charCodeAt(bounded.length - 1);
	if (text.length > MAX_EVIDENCE_INPUT && last >= 0xd8_00 && last <= 0xdb_ff) {
		bounded = bounded.slice(0, -1);
	}
	bounded = bounded.replaceAll(/\p{Cf}/gu, "");
	return rewriteMarkdown(
		rewriteMarkdown(bounded, true, () => "(image removed)"),
		false,
		(label) => label,
	)
		.replaceAll(BARE_URL, (url) => (isGithub(url) ? url : "(link removed)"))
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(/(?<!&amp;)#(?=\d)/g, "#\u200B");
}
