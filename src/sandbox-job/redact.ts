const MAX_SCAN_INPUT = 1_000_000;
const MAX_OUTPUT = 20_000;
const MASK = "\uE000redacted\uE001";
const RESERVED = /[\uE000\uE001]/g;
const ESCAPE = /(?<!\\)\\+(?:u([0-9a-fA-F]{4})|x([0-9a-fA-F]{2}))/g;

const JWT_RUN = /^eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/;

const DQUOTED = String.raw`\\*"(?:[^"\\]|\\[\s\S])*"?`;
const SQUOTED = String.raw`\\*'(?:[^'\\]|\\[\s\S])*'?`;
const SEPARATOR = String.raw`[:=\u2236]`;
const INVISIBLE = /\p{Cf}|͏|\p{Variation_Selector}/gu;

const NAME_RUN = /[\w-]+/g;
const CREDENTIAL_NAME =
	/token|secret|password|passwd|pwd|passphrase|credential|authorization|cookie|key/i;
const COOKIE_NAME = /cookie/i;
const AFTER_NAME = new RegExp(
	String.raw`\\*["']?\s{0,8}${SEPARATOR}\s{0,8}`,
	"y",
);
const COOKIE_VALUE = /[^\n]+/y;
const PAIR_VALUE = new RegExp(
	String.raw`\[redacted\][^\n]*|\\*["']\[redacted\]\\*["'][^\n]*|${DQUOTED}|${SQUOTED}|[^\s"',;&]+`,
	"y",
);

/**
 * Masks the value of every `name=value` or `name: value` pair whose name is a
 * run of word characters containing a credential word, whatever its length.
 * Each name run is examined once and the scan resumes after a masked value, so
 * no character is read twice.
 */
function redactPairs(text: string): string {
	let out = "";
	let copied = 0;
	NAME_RUN.lastIndex = 0;
	for (let name = NAME_RUN.exec(text); name; name = NAME_RUN.exec(text)) {
		if (!CREDENTIAL_NAME.test(name[0])) continue;
		const nameEnd = name.index + name[0].length;
		AFTER_NAME.lastIndex = nameEnd;
		const separator = AFTER_NAME.exec(text);
		if (!separator) continue;
		const valueStart = nameEnd + separator[0].length;
		const pattern = COOKIE_NAME.test(name[0]) ? COOKIE_VALUE : PAIR_VALUE;
		pattern.lastIndex = valueStart;
		const value = pattern.exec(text);
		if (!value) continue;
		out += `${text.slice(copied, valueStart)}${MASK}`;
		copied = valueStart + value[0].length;
		NAME_RUN.lastIndex = copied;
	}
	return out + text.slice(copied);
}

function redactOnce(text: string): string {
	const patterned = PATTERNS.reduce(
		(out, [pattern, to]) => out.replace(pattern, to as string),
		text,
	);
	return redactPairs(patterned);
}

const PATTERNS: [RegExp, string | ((match: string) => string)][] = [
	[
		/-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
		MASK,
	],
	[/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/]+@/gi, `$1${MASK}@`],
	[/(?<![\w.-])[\w.-]+/g, (run) => (JWT_RUN.test(run) ? MASK : run)],
	[/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g, MASK],
	[/\bsk-[A-Za-z0-9_-]{16,}/g, MASK],
	[/\bsk_(?:live|test)_[A-Za-z0-9]{16,}/g, MASK],
	[/\bAIza[\w-]{30,}/g, MASK],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g, MASK],
	[/\bnpm_[A-Za-z0-9]{20,}/g, MASK],
	[/\bglpat-[\w-]{20,}/g, MASK],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, MASK],
	[
		new RegExp(
			String.raw`(authorization["']?\s{0,8}${SEPARATOR}\s{0,8})(?:"(?:[^"\\\n]|\\[\s\S])*"?|'(?:[^'\\\n]|\\[\s\S])*'?|[^\n]+)`,
			"gi",
		),
		`$1${MASK}`,
	],
	[/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, `$1 ${MASK}`],
];

function decodeEscape(
	match: string,
	unicode: string | undefined,
	hex: string | undefined,
): string {
	const code = Number.parseInt(unicode ?? hex ?? "", 16);
	return code < 0x20 ||
		code === 0x22 ||
		code === 0x27 ||
		code === 0x5c ||
		code === 0xe0_00 ||
		code === 0xe0_01
		? match
		: String.fromCharCode(code);
}

/** Masks credentials in text bound for a status file or a log: URL userinfo (up to the last `@` before the path), common token shapes, bearer headers, and `name=value` pairs whose name contains token, secret, password, passwd, pwd, passphrase, cookie, credential or key (so api_key, PRIVATE_KEY and SECRET_ACCESS_KEY alike), quoted values included. Redaction is a pipeline of four stages, each `redactOnce` over a transform of the previous stage's already masked output, so no transform can put a boundary back into a value that was masked: the text as written (format characters stripped), then in NFKC form (so a fullwidth backslash or `u` becomes a real escape), then with `\\uXXXX` and `\\xHH` escapes decoded (control characters, quotes, backslashes and the private marker stay escaped), then in NFKC form again because decoded text can itself contain compatibility characters. Each stage is cut to the scan limit. Masks are written as a private marker during the passes and turned into `[redacted]` at the end, so text that already reads `[redacted]` is never trusted: a literal marker in a pair value masks the rest of its line. Everything is redacted first and the result cut to 20,000 characters after, so a credential cannot straddle the cutoff; the scan itself reads at most 1,000,000 characters and every pattern is bounded and the name scan reads each character once, so cost stays linear. */
export function redact(text: string): string {
	const stages: ((previous: string) => string)[] = [
		(previous) => previous,
		(previous) => previous.normalize("NFKC"),
		(previous) => previous.replaceAll(ESCAPE, decodeEscape),
		(previous) => previous.normalize("NFKC"),
	];
	const masked = stages.reduce(
		(previous, transform) =>
			redactOnce(transform(previous).replaceAll(INVISIBLE, "")).slice(
				0,
				MAX_SCAN_INPUT,
			),
		text.slice(0, MAX_SCAN_INPUT).replaceAll(RESERVED, ""),
	);
	return masked.replaceAll(MASK, "[redacted]").slice(0, MAX_OUTPUT);
}
