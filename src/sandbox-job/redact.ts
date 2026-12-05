const PATTERNS: [RegExp, string][] = [
	[/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]+@/gi, "$1[redacted]@"],
	[/\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]*/g, "[redacted]"],
	[/\b(?:gh[pousr]_|github_pat_)[A-Za-z0-9_]{20,}/g, "[redacted]"],
	[/\bsk-[A-Za-z0-9_-]{16,}/g, "[redacted]"],
	[/\bAIza[\w-]{30,}/g, "[redacted]"],
	[/\bxox[abprs]-[A-Za-z0-9-]{10,}/g, "[redacted]"],
	[/\b(Bearer|Basic)\s+[\w.~+/=-]{8,}/gi, "$1 [redacted]"],
	[
		/\b(x-access-token|authorization|x-api-key|api[_-]?key|token|password|passwd|secret)(["']?\s*[:=]\s*)["']?[^\s"',;]+/gi,
		"$1$2[redacted]",
	],
];

/** Masks credentials in text bound for a status file or a log: URL userinfo, common token shapes, bearer and key headers, and `password=` style pairs. */
export function redact(text: string): string {
	return PATTERNS.reduce(
		(out, [pattern, to]) => out.replace(pattern, to),
		text,
	);
}
