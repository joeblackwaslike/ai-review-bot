import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { compileGlob } from "./glob-match.js";
import {
	declarationPattern,
	declaredName,
	extensionsOf,
	languageOf,
	languageOfExtension,
	wordPattern,
} from "./lexical-symbols.js";
import { paginate } from "./paging.js";
import {
	escapeGlobPath,
	hasControlCharacter,
	normalizeRepoPath,
	safeGlob,
} from "./paths.js";
import { perFile, searchAll } from "./search.js";
import { containsSecret, isSensitivePath } from "./sensitive-paths.js";
import type {
	BlobReader,
	Declaration,
	Page,
	Ref,
	Site,
	SymbolBackend,
	ToolError,
	Workspace,
} from "./types.js";

const DEFAULT_LIMIT = 25;
const MAX_LIMIT = 100;
const MAX_AMBIGUOUS_LISTED = 10;
const MAX_BACKEND_RESULTS = 5000;
const MAX_SOURCE_LINES = 200;
const MAX_NAME_CHARS = 256;
const BACKEND_FAILED = "symbol backend failed";
const PATHS_FAILED = "could not check symbol paths";
const SOURCE_FAILED = "could not read declaration source";

export interface SymbolEnv {
	ws: Workspace;
	backend: SymbolBackend;
	reader: BlobReader;
	signal?: AbortSignal | undefined;
	semanticLanguages?: ReadonlySet<string> | undefined;
}

type Precision = { precision: "semantic" | "lexical" };
type Paging = {
	offset?: number | undefined;
	limit?: number | undefined;
};
type SymbolPage<T> = Page<T> & Precision;
type ReferencePage = SymbolPage<Site> & { per_file: Record<string, number> };

const fail = (error: ToolError["error"], message: string): ToolError => ({
	error,
	message,
});

const byPathThenLine = (
	a: { path: string; line: number },
	b: { path: string; line: number },
): number => (a.path < b.path ? -1 : a.path > b.path ? 1 : a.line - b.line);

const badRef = (ref: string): ToolError | undefined =>
	ref === "head" || ref === "base"
		? undefined
		: fail("bad_args", 'ref must be "head" or "base"');

const isToolError = (value: unknown): value is ToolError =>
	typeof value === "object" && value !== null && "error" in value;

function unsupportedLanguage(
	env: SymbolEnv,
	target: string | undefined,
): string | undefined {
	if (env.semanticLanguages === undefined || target === undefined) {
		return undefined;
	}
	const supported = env.semanticLanguages;
	return extensionsOf(target)
		.map((ext) => languageOfExtension(ext) ?? ext)
		.find((lang) => !supported.has(lang));
}

function lexicalReason(
	env: SymbolEnv,
	ref: Ref,
	target: string | undefined,
): string | undefined {
	if (ref === "base") return "base-side symbol results are lexical";
	const state = env.backend.available();
	if (state !== "ready") return `the symbol server is ${state}`;
	const unsupported = unsupportedLanguage(env, target);
	return unsupported === undefined
		? undefined
		: `no symbol server for ${unsupported}`;
}

function semanticNotes(env: SymbolEnv, lang: string | undefined): string[] {
	const coverage =
		lang === undefined && env.semanticLanguages !== undefined
			? [
					`only ${[...env.semanticLanguages].sort().join(", ")} are indexed by the symbol server; results for other languages may be missing`,
				]
			: [];
	return [...coverage, ...(env.ws.degraded ?? [])];
}

function lexicalNotes(
	env: SymbolEnv,
	reason: string,
	candidatesFor: string,
): string[] {
	return [
		`lexical results: ${reason}; items are candidates, not ${candidatesFor}`,
		...(env.ws.degraded ?? []),
	];
}

const errorMessage = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);

async function attempt<T>(
	env: SymbolEnv,
	label: string,
	run: () => Promise<T> | T,
): Promise<T | ToolError> {
	try {
		return await run();
	} catch (error) {
		if (env.signal?.aborted) throw error;
		return { ...fail("tool_failed", label), detail: errorMessage(error) };
	}
}

function globFilter(
	glob: string | undefined,
): { matches?: (path: string) => boolean } | ToolError {
	if (glob === undefined) return {};
	const compiled = compileGlob(glob);
	return "matches" in compiled
		? compiled
		: fail("bad_args", "glob expands to too many alternatives");
}

function badName(name: string): ToolError | undefined {
	if (name.trim() === "") return fail("bad_args", "name is required");
	if (name.length > MAX_NAME_CHARS) {
		return fail("bad_args", `name is longer than ${MAX_NAME_CHARS} characters`);
	}
	if (hasControlCharacter(name)) {
		return fail("bad_args", "control characters are not allowed in name");
	}
	return undefined;
}

function isMissing(err: unknown): boolean {
	const code =
		typeof err === "object" && err !== null && "code" in err
			? err.code
			: undefined;
	return code === "ENOENT" || code === "ENOTDIR";
}

interface Kept<T> {
	items: T[];
	notes: string[];
	exact: boolean;
}

async function insideHead<T extends { path: string }>(
	env: SymbolEnv,
	items: T[],
): Promise<Kept<T>> {
	env.signal?.throwIfAborted();
	const root = await realpath(env.ws.headRoot);
	const dropped = { missing: 0, excluded: 0, outside: 0, invalid: 0 };
	const kept: T[] = [];
	for (const item of items.slice(0, MAX_BACKEND_RESULTS)) {
		env.signal?.throwIfAborted();
		const norm = normalizeRepoPath(item.path);
		if (!("ok" in norm)) {
			dropped.invalid++;
			continue;
		}
		const holdsToken = Object.values(item).some(
			(v) => typeof v === "string" && containsSecret(v),
		);
		if (
			env.ws.excluded(norm.path) ||
			isSensitivePath(norm.path) ||
			holdsToken
		) {
			dropped.excluded++;
			continue;
		}
		try {
			const real = await realpath(join(env.ws.headRoot, norm.path));
			if (real === root || real.startsWith(root + sep)) {
				kept.push({ ...item, path: norm.path });
			} else {
				dropped.outside++;
			}
		} catch (error) {
			if (!isMissing(error)) throw error;
			dropped.missing++;
		}
	}
	const total =
		dropped.missing + dropped.excluded + dropped.outside + dropped.invalid;
	const parts = [
		dropped.missing > 0 ? `${dropped.missing} missing` : "",
		dropped.excluded > 0 ? `${dropped.excluded} excluded` : "",
		dropped.outside > 0 ? `${dropped.outside} outside the head checkout` : "",
		dropped.invalid > 0 ? `${dropped.invalid} invalid path` : "",
	].filter((part) => part !== "");
	const capped = items.length > MAX_BACKEND_RESULTS;
	return {
		items: kept,
		notes: [
			...(capped ? [`backend results capped at ${MAX_BACKEND_RESULTS}`] : []),
			...(total > 0
				? [
						`${total} ${total === 1 ? "result" : "results"} dropped: ${parts.join(", ")}`,
					]
				: []),
		],
		exact: !capped && total === 0,
	};
}

interface Hit {
	path: string;
	line: number;
	context: string;
}

async function lexicalSearch(
	env: SymbolEnv,
	input: { pattern: string; ref: Ref; glob?: string | undefined },
): Promise<{ hits: Hit[]; exact: boolean; notes: string[] } | ToolError> {
	const all = await searchAll(env, input);
	if ("error" in all) return all;
	return { hits: all.matches, exact: !all.capped, notes: all.notes };
}

function lexicalPage<T>(
	items: T[],
	paging: Paging,
	env: SymbolEnv,
	reason: string,
	candidatesFor: string,
	found: { exact: boolean; notes: string[] },
): SymbolPage<T> {
	return {
		...paginate(items, {
			...paging,
			defaultLimit: DEFAULT_LIMIT,
			maxLimit: MAX_LIMIT,
			totalExact: found.exact,
			notes: [...lexicalNotes(env, reason, candidatesFor), ...found.notes],
		}),
		precision: "lexical",
	};
}

const UNAVAILABLE: Record<string, string> = {
	binary: "binary",
	too_large: "too large",
	missing: "missing",
	directory: "a directory",
	submodule: "a submodule",
	lfs_pointer: "an LFS pointer",
};

type LoadedSource = { lines: string[] } | { unavailable: string };

async function withSources(
	env: SymbolEnv,
	decls: Declaration[],
): Promise<{ items: (Declaration & { source: string })[]; notes: string[] }> {
	const notes: string[] = [];
	const items: (Declaration & { source: string })[] = [];
	const loaded = new Map<string, LoadedSource>();
	for (const d of decls) {
		let file = loaded.get(d.path);
		if (file === undefined) {
			const blob = await env.reader.read("head", d.path, env.signal);
			if (blob.kind === "text" && containsSecret(blob.text)) {
				file = { unavailable: "excluded" };
			} else if (blob.kind === "text") {
				const lines = blob.text.split(/\r?\n/);
				if (lines.at(-1) === "") lines.pop();
				file = { lines };
			} else {
				file = { unavailable: UNAVAILABLE[blob.kind] ?? blob.kind };
			}
			loaded.set(d.path, file);
		}
		let source = "";
		if ("unavailable" in file) {
			notes.push(
				`source unavailable for ${d.path}:${d.line}: ${file.unavailable}`,
			);
		} else if (d.line > file.lines.length) {
			notes.push(
				`line ${d.line} is past the end of ${d.path} (${file.lines.length} lines)`,
			);
		} else {
			const last = Math.max(d.end ?? d.line, d.line);
			const stop = Math.min(last, d.line - 1 + MAX_SOURCE_LINES);
			source = file.lines.slice(d.line - 1, stop).join("\n");
			if (last > stop) {
				notes.push(
					`source for ${d.path}:${d.line} truncated to ${MAX_SOURCE_LINES} lines`,
				);
			}
		}
		items.push({ ...d, source });
	}
	return { items, notes };
}

/** List the declarations in one file: semantic from the symbol backend, or lexical candidates from ripgrep. */
export async function symbolsOverview(
	env: SymbolEnv,
	input: { path: string; ref: Ref } & Paging,
): Promise<SymbolPage<Declaration> | ToolError> {
	env.signal?.throwIfAborted();
	const badRefError = badRef(input.ref);
	if (badRefError) return badRefError;
	const norm = normalizeRepoPath(input.path);
	if (!("ok" in norm)) return norm;
	if (env.ws.excluded(norm.path) || isSensitivePath(norm.path)) {
		return fail("excluded", `${norm.path} is excluded from review`);
	}
	const lang = languageOf(norm.path);
	const reason = await attempt(env, BACKEND_FAILED, () =>
		lexicalReason(env, input.ref, norm.path),
	);
	if (isToolError(reason)) return reason;

	if (reason === undefined) {
		const raw = await attempt(env, BACKEND_FAILED, () =>
			env.backend.symbols(norm.path),
		);
		if (isToolError(raw)) return raw;
		const kept = await attempt(env, PATHS_FAILED, () => insideHead(env, raw));
		if (isToolError(kept)) return kept;
		return {
			...paginate(kept.items.sort(byPathThenLine), {
				...input,
				defaultLimit: DEFAULT_LIMIT,
				maxLimit: MAX_LIMIT,
				totalExact: kept.exact,
				notes: [...semanticNotes(env, lang), ...kept.notes],
			}),
			precision: "semantic",
		};
	}

	const pattern = lang === undefined ? undefined : declarationPattern(lang);
	if (pattern === undefined) {
		return lexicalPage([], input, env, reason, "declarations", {
			exact: true,
			notes: [`no declaration patterns for ${lang ?? "this file type"}`],
		});
	}
	const found = await lexicalSearch(env, {
		pattern,
		ref: input.ref,
		glob: escapeGlobPath(norm.path),
	});
	if ("error" in found) return found;
	const items: Declaration[] = found.hits
		.filter((h) => h.path === norm.path)
		.map((h) => ({
			name: declaredName(h.context, lang),
			path: h.path,
			line: h.line,
			end: null,
			kind: "candidate",
		}));
	return lexicalPage(items, input, env, reason, "declarations", found);
}

/** Find where `name` is declared: semantic with source text from the blob reader, or lexical candidates. */
export async function findSymbol(
	env: SymbolEnv,
	input: { name: string; ref: Ref; glob?: string | undefined } & Paging,
): Promise<SymbolPage<Declaration & { source: string }> | ToolError> {
	env.signal?.throwIfAborted();
	const badRefError = badRef(input.ref);
	if (badRefError) return badRefError;
	const invalid = badName(input.name);
	if (invalid) return invalid;
	const glob = safeGlob(input.glob);
	if (!("ok" in glob)) return glob;
	const globPattern = glob.glob;
	const filter = globFilter(globPattern);
	if (isToolError(filter)) return filter;
	const lang = globPattern === undefined ? undefined : languageOf(globPattern);
	const reason = await attempt(env, BACKEND_FAILED, () =>
		lexicalReason(env, input.ref, globPattern),
	);
	if (isToolError(reason)) return reason;

	if (reason === undefined) {
		const raw = await attempt(env, BACKEND_FAILED, () =>
			env.backend.find(input.name, {}),
		);
		if (isToolError(raw)) return raw;
		const matches = filter.matches;
		const globbed =
			matches === undefined ? raw : raw.filter((d) => matches(d.path));
		const kept = await attempt(env, PATHS_FAILED, () =>
			insideHead(env, globbed),
		);
		if (isToolError(kept)) return kept;
		const page = paginate(kept.items.sort(byPathThenLine), {
			...input,
			defaultLimit: DEFAULT_LIMIT,
			maxLimit: MAX_LIMIT,
			totalExact: kept.exact,
			notes: [...semanticNotes(env, lang), ...kept.notes],
		});
		const sourced = await attempt(env, SOURCE_FAILED, () =>
			withSources(env, page.items),
		);
		if (isToolError(sourced)) return sourced;
		return {
			...page,
			items: sourced.items,
			notes: [...page.notes, ...sourced.notes],
			precision: "semantic",
		};
	}

	const declared =
		globPattern !== undefined && lang === undefined
			? undefined
			: declarationPattern(lang, input.name);
	const found = await lexicalSearch(env, {
		pattern: declared ?? wordPattern(input.name),
		ref: input.ref,
		glob: globPattern,
	});
	if ("error" in found) return found;
	const items = found.hits.map((h) => ({
		name: input.name,
		path: h.path,
		line: h.line,
		end: null,
		kind: "candidate",
		source: "",
	}));
	return lexicalPage(items, input, env, reason, "declarations", {
		...found,
		notes: [
			...found.notes,
			...(declared === undefined
				? [
						`no declaration patterns for ${lang ?? "this file type"}; results are word matches`,
					]
				: []),
		],
	});
}

/** Find reference sites of `name`: semantic through the backend, or a word-boundary search in lexical mode. */
export async function findReferences(
	env: SymbolEnv,
	input: {
		name: string;
		ref: Ref;
		path?: string | undefined;
		glob?: string | undefined;
	} & Paging,
): Promise<ReferencePage | ToolError> {
	env.signal?.throwIfAborted();
	const badRefError = badRef(input.ref);
	if (badRefError) return badRefError;
	const invalid = badName(input.name);
	if (invalid) return invalid;
	const glob = safeGlob(input.glob);
	if (!("ok" in glob)) return glob;
	const globPattern = glob.glob;
	const filter = globFilter(globPattern);
	if (isToolError(filter)) return filter;
	let declPath: string | undefined;
	if (input.path !== undefined) {
		const norm = normalizeRepoPath(input.path);
		if (!("ok" in norm)) return norm;
		declPath = norm.path;
	}
	const lang = languageOf(declPath ?? globPattern ?? "");
	const reason = await attempt(
		env,
		BACKEND_FAILED,
		() =>
			lexicalReason(env, input.ref, declPath) ??
			lexicalReason(env, input.ref, globPattern),
	);
	if (isToolError(reason)) return reason;

	if (reason === undefined) {
		const raw = await attempt(env, BACKEND_FAILED, () =>
			env.backend.find(input.name, { path: declPath }),
		);
		if (isToolError(raw)) return raw;
		const keptDecls = await attempt(env, PATHS_FAILED, () =>
			insideHead(env, raw),
		);
		if (isToolError(keptDecls)) return keptDecls;
		if (raw.length > MAX_BACKEND_RESULTS && declPath === undefined) {
			return fail(
				"bad_args",
				`too many declarations of ${input.name}; pass path`,
			);
		}
		const decls = keptDecls.items.filter(
			(d) => declPath === undefined || d.path === declPath,
		);
		const distinct = [
			...new Map(decls.map((d) => [`${d.path}:${d.line}`, d])).values(),
		].sort(byPathThenLine);
		if (distinct.length > 1) {
			return fail(
				"ambiguous",
				`${distinct.length} declarations of ${input.name}: ${distinct
					.slice(0, MAX_AMBIGUOUS_LISTED)
					.map((d) => `${d.path}:${d.line}`)
					.join(", ")}${
					distinct.length > MAX_AMBIGUOUS_LISTED
						? ` and ${distinct.length - MAX_AMBIGUOUS_LISTED} more`
						: ""
				}; pass path to choose one`,
			);
		}
		const [only] = distinct;
		const sites =
			only === undefined
				? []
				: await attempt(env, BACKEND_FAILED, () =>
						env.backend.references(only),
					);
		if (isToolError(sites)) return sites;
		const matches = filter.matches;
		const globbed =
			matches === undefined ? sites : sites.filter((s) => matches(s.path));
		const keptSites = await attempt(env, PATHS_FAILED, () =>
			insideHead(env, globbed),
		);
		if (isToolError(keptSites)) return keptSites;
		const items = keptSites.items.sort(byPathThenLine);
		return {
			...paginate(items, {
				...input,
				defaultLimit: DEFAULT_LIMIT,
				maxLimit: MAX_LIMIT,
				totalExact: keptDecls.exact && keptSites.exact,
				notes: [
					...semanticNotes(env, lang),
					...keptDecls.notes,
					...keptSites.notes,
					...(only === undefined
						? [`no declaration of ${input.name} found by the symbol server`]
						: []),
				],
			}),
			per_file: perFile(items),
			precision: "semantic",
		};
	}

	const found = await lexicalSearch(env, {
		pattern: wordPattern(input.name),
		ref: input.ref,
		glob: globPattern,
	});
	if ("error" in found) return found;
	return {
		...lexicalPage(
			found.hits,
			input,
			env,
			reason,
			"confirmed references",
			found,
		),
		per_file: perFile(found.hits),
	};
}
