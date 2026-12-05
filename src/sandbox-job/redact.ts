const MAX_SCAN_INPUT = 1_000_000;
const MAX_OUTPUT = 20_000;

const JWT_RUN = /^eyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/;

const DQUOTED = String.raw`\\*"(?:[^"\\]|\\.)*"?`;
const SQUOTED = String.raw`\\*'(?:[^'\\]|\\.)*'?`;
const SEPARATOR = String.raw`[:=\u2236]`;
const INVISIBLE = /[\u200b-\u200d\u2060\ufeff]/g;

const PATTERNS: [RegExp, string | ((match: string) => string)][] = [
	[
		/-----BEGIN [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----[\s\S]*?(?:-----END [A-Z ]{0,40}PRIVATE KEY(?: BLOCK)?-----|$)/g,
		"[redacted]",
	],
	[/\b([a-z][a-z0-9+.-]{0,31}:\/\/)[^\s/]+@/gi, "$1[redacted]@"],
	[/(?<![\w.-])[\w.-]+/g, (run) => (JWT_RUN.test(run) ? "[redacted]" : run)],
	[/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g, "[redacted]"],
	[/\bsk-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
	[/\bsk_(?:live|test)_[A-Za-z0-9]{16,}/g, "[redacted]"],
	[/\bAIza[\w-]{30,}/g, "[redacted]"],
	[/\b(?:AKIA|ASIA)[0-9A-Z]{16}(?![0-9A-Z])/g, "[redacted]"],
	[/\bnpm_[A-Za-z0-9]{20,}/g, "[redacted]"],
	[/\bglpat-[\w-]{20,}/g, "[redacted]"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
	[
		new RegExp(
			String.raw`(authorization["']?\s{0,8}${SEPARATOR}\s{0,8})(?:"(?:[^"\\\n]|\\.)*"?|'(?:[^'\\\n]|\\.)*'?|[^\n]+)`,
			"gi",
		),
		"$1[redacted]",
	],
	[
		new RegExp(
			String.raw`(cookie[\w-]{0,32}\\*["']?\s{0,8}${SEPARATOR}\s{0,8})[^\n]+`,
			"gi",
		),
		"$1[redacted]",
	],
	[/\b(Bearer|Basic)\s+[\w.~+/=-]+/gi, "$1 [redacted]"],
	[
		new RegExp(
			String.raw`(token|secret|password|passwd|pwd|passphrase|credential|authorization|key)([\w-]{0,64}\\*["']?\s{0,8}${SEPARATOR}\s{0,8})(?:${DQUOTED}|${SQUOTED}|[^\s"',;&]+)`,
			"gi",
		),
		"$1$2[redacted]",
	],
];

/** Masks credentials in text bound for a status file or a log: URL userinfo (up to the last `@` before the path), common token shapes, bearer headers, and `name=value` pairs whose name contains token, secret, password, passwd, pwd, passphrase, cookie, credential or key (so api_key, PRIVATE_KEY and SECRET_ACCESS_KEY alike), quoted values included. Everything is redacted first and the result cut to 20,000 characters after, so a credential cannot straddle the cutoff; the scan itself reads at most 1,000,000 characters and every pattern is bounded, so cost stays linear. */
export function redact(text: string): string {
	return PATTERNS.reduce(
		(out, [pattern, to]) => out.replace(pattern, to as string),
		text
			.slice(0, MAX_SCAN_INPUT)
			.normalize("NFKC")
			.replace(INVISIBLE, "")
			.slice(0, MAX_SCAN_INPUT),
	).slice(0, MAX_OUTPUT);
}
