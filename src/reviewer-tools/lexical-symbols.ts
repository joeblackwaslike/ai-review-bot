const NAME = "[A-Za-z_$][A-Za-z0-9_$]*";

const JS_LIKE =
	/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:async\s+)?(?:function\*?|class|const|type|interface)\s+/;

const TABLE: Record<string, RegExp> = {
	ts: JS_LIKE,
	js: JS_LIKE,
	py: /^\s*(?:async\s+)?(?:def|class)\s+/,
	go: /^\s*(?:func|type|const|var)\s+(?:\([^)]*\)\s*)?/,
	rust: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:fn|struct|enum|trait|type|const|static)\s+/,
};

const EXTENSIONS: Record<string, string> = {
	ts: "ts",
	tsx: "ts",
	mts: "ts",
	cts: "ts",
	js: "js",
	jsx: "js",
	mjs: "js",
	cjs: "js",
	py: "py",
	go: "go",
	rs: "rust",
};

/** The declaration-prefix pattern for a language (ends right before the declared name), or undefined when the table has no entry. */
export function lexicalDeclarations(lang: string): RegExp | undefined {
	return TABLE[lang];
}

/** Map a path or glob to a table language key by its trailing extension, or undefined when unknown. */
export function languageOf(pathOrGlob: string): string | undefined {
	const match = /\.([A-Za-z0-9]+)\}?$/.exec(pathOrGlob);
	return match?.[1] === undefined
		? undefined
		: EXTENSIONS[match[1].toLowerCase()];
}

/** Escape a literal for use inside a regular expression. */
export function escapeRegex(text: string): string {
	return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Ripgrep pattern for declarations of `name`, or any declaration when `name` is omitted; undefined when no table applies. */
export function declarationPattern(
	lang: string | undefined,
	name?: string,
): string | undefined {
	const prefixes =
		lang === undefined
			? [...new Set(Object.values(TABLE))].map((re) => re.source)
			: [TABLE[lang]?.source].filter((s): s is string => s !== undefined);
	if (prefixes.length === 0) return undefined;
	const tail = name === undefined ? NAME : `${escapeRegex(name)}\\b`;
	return `(?:${prefixes.map((p) => `(?:${p})`).join("|")})${tail}`;
}

/** Pull the declared name out of a matched declaration line. */
export function declaredName(line: string, lang: string | undefined): string {
	const sources =
		lang === undefined
			? Object.values(TABLE)
			: [TABLE[lang]].filter((re): re is RegExp => re !== undefined);
	for (const prefix of sources) {
		const found = new RegExp(`${prefix.source}(${NAME})`).exec(line);
		if (found?.[1] !== undefined) return found[1];
	}
	return line.trim();
}
