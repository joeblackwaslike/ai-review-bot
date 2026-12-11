const NAME = "[A-Za-z_$][A-Za-z0-9_$]*";

const JS_LIKE =
	/^\s*(?:export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(?:async\s+)?(?:function\*?|class|const\s+enum|const|let|var|type|interface|enum)\s+/;

const TABLE: Record<string, RegExp> = {
	ts: JS_LIKE,
	js: JS_LIKE,
	py: /^\s*(?:async\s+)?(?:def|class)\s+/,
	go: /^\s*(?:func|type|const|var)\s+(?:\([^)]*\)\s*)?/,
	rust: /^\s*(?:pub(?:\([^)]*\))?\s+)?(?:async\s+)?(?:unsafe\s+)?(?:(?:fn|struct|enum|trait|type|const|static|mod)|impl(?:<[^>]*>)?)\s+/,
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
	return Object.hasOwn(TABLE, lang) ? TABLE[lang] : undefined;
}

/** The table language for one file extension, or undefined when unknown. */
export function languageOfExtension(ext: string): string | undefined {
	const key = ext.toLowerCase();
	return Object.hasOwn(EXTENSIONS, key) ? EXTENSIONS[key] : undefined;
}

/** The lowercase extensions a path or glob ends in: one, or each member of a trailing `{a,b}` group; empty when it has none. */
export function extensionsOf(pathOrGlob: string): string[] {
	const match = /\.(?:([A-Za-z0-9]+)|\{([A-Za-z0-9,]+)\})$/.exec(pathOrGlob);
	const found = match?.[1] ?? match?.[2];
	return found === undefined ? [] : found.toLowerCase().split(",");
}

/** Map a path or glob to a table language key by its trailing extension, or `{a,b}` extension group when every member is the same language; undefined when unknown or mixed. */
export function languageOf(pathOrGlob: string): string | undefined {
	const languages = new Set(
		extensionsOf(pathOrGlob).map((ext) => languageOfExtension(ext)),
	);
	const [only] = languages;
	return languages.size === 1 ? only : undefined;
}

/** Ripgrep pattern for `name` as a whole word, treating `$` as a word character. */
export function wordPattern(name: string): string {
	return `(?:^|[^\\w$])${escapeRegex(name)}(?:[^\\w$]|$)`;
}

/** Escape a literal for use inside a regular expression. */
export function escapeRegex(text: string): string {
	return text.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`);
}

/** Ripgrep pattern for declarations of `name`, or any declaration when `name` is omitted; undefined when no table applies. */
export function declarationPattern(
	lang: string | undefined,
	name?: string,
): string | undefined {
	const prefixes =
		lang === undefined
			? [...new Set(Object.values(TABLE))].map((re) => re.source)
			: [lexicalDeclarations(lang)?.source].filter(
					(s): s is string => s !== undefined,
				);
	if (prefixes.length === 0) return undefined;
	const tail = name === undefined ? NAME : `${escapeRegex(name)}(?:[^\\w$]|$)`;
	return `(?:${prefixes.map((p) => `(?:${p})`).join("|")})${tail}`;
}

/** Pull the declared name out of a matched declaration line. */
export function declaredName(line: string, lang: string | undefined): string {
	const sources =
		lang === undefined
			? Object.values(TABLE)
			: [lexicalDeclarations(lang)].filter(
					(re): re is RegExp => re !== undefined,
				);
	for (const prefix of sources) {
		const found = new RegExp(`${prefix.source}(${NAME})`).exec(line);
		if (found?.[1] !== undefined) return found[1];
	}
	return line.trim();
}
