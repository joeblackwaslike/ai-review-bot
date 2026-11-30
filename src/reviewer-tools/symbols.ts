import { realpath } from "node:fs/promises";
import { join, sep } from "node:path";
import { globMatches } from "./glob-match.js";
import {
	declarationPattern,
	declaredName,
	escapeRegex,
	languageOf,
} from "./lexical-symbols.js";
import { paginate } from "./paging.js";
import { escapeGlobPath, normalizeRepoPath, safeGlob } from "./paths.js";
import { perFile, searchAll } from "./search.js";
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

export interface SymbolEnv {
	ws: Workspace;
	backend: SymbolBackend;
	reader: BlobReader;
	signal?: AbortSignal;
	semanticLanguages?: ReadonlySet<string>;
}

type Precision = { precision: "semantic" | "lexical" };
type Paging = { offset?: number; limit?: number };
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

function lexicalReason(
	env: SymbolEnv,
	ref: Ref,
	lang: string | undefined,
): string | undefined {
	if (ref === "base") return "base-side symbol results are lexical";
	const state = env.backend.available();
	if (state !== "ready") return `the symbol server is ${state}`;
	if (
		lang !== undefined &&
		env.semanticLanguages !== undefined &&
		!env.semanticLanguages.has(lang)
	) {
		return `no symbol server for ${lang}`;
	}
	return undefined;
}

function pageNotes(env: SymbolEnv, reason: string | undefined): string[] {
	return [
		...(reason === undefined
			? []
			: [`lexical results: ${reason}; items are candidates, not declarations`]),
		...(env.ws.degraded ?? []),
	];
}

async function insideHead<T extends { path: string }>(
	env: SymbolEnv,
	items: T[],
): Promise<T[]> {
	const root = await realpath(env.ws.headRoot);
	const kept: T[] = [];
	for (const item of items) {
		const norm = normalizeRepoPath(item.path);
		if (!("ok" in norm) || env.ws.excluded(norm.path)) continue;
		try {
			const real = await realpath(join(env.ws.headRoot, norm.path));
			if (real === root || real.startsWith(root + sep)) {
				kept.push({ ...item, path: norm.path });
			}
		} catch {}
	}
	return kept;
}

async function attempt<T>(run: () => Promise<T>): Promise<T | ToolError> {
	try {
		return await run();
	} catch (err) {
		return fail(
			"tool_failed",
			`symbol backend failed: ${(err as Error).message}`,
		);
	}
}

interface Hit {
	path: string;
	line: number;
	context: string;
}

async function lexicalSearch(
	env: SymbolEnv,
	input: { pattern: string; ref: Ref; glob?: string },
): Promise<{ hits: Hit[]; exact: boolean; notes: string[] } | ToolError> {
	const all = await searchAll(env, input);
	if ("error" in all) return all;
	return { hits: all.matches, exact: !all.capped, notes: all.notes };
}

function lexicalPage<T>(
	items: T[],
	paging: Paging,
	env: SymbolEnv,
	reason: string | undefined,
	found: { exact: boolean; notes: string[] },
): SymbolPage<T> {
	return {
		...paginate(items, {
			...paging,
			defaultLimit: DEFAULT_LIMIT,
			maxLimit: MAX_LIMIT,
			totalExact: found.exact,
			notes: [...pageNotes(env, reason), ...found.notes],
		}),
		precision: "lexical",
	};
}

function sourceLines(text: string, line: number, end: number | null): string {
	const last = Math.max(end ?? line, line);
	return text
		.split(/\r?\n/)
		.slice(line - 1, last)
		.join("\n");
}

const UNAVAILABLE: Record<string, string> = {
	binary: "binary",
	too_large: "too large",
	missing: "missing",
	directory: "a directory",
	submodule: "a submodule",
	lfs_pointer: "an LFS pointer",
};

async function withSources(
	env: SymbolEnv,
	decls: Declaration[],
): Promise<{ items: (Declaration & { source: string })[]; notes: string[] }> {
	const notes: string[] = [];
	const items: (Declaration & { source: string })[] = [];
	for (const d of decls) {
		let source = "";
		const blob = await env.reader.read("head", d.path);
		if (blob.kind === "text") {
			source = sourceLines(blob.text, d.line, d.end);
		} else {
			notes.push(
				`source unavailable for ${d.path}:${d.line}: ${UNAVAILABLE[blob.kind] ?? blob.kind}`,
			);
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
	const norm = normalizeRepoPath(input.path);
	if (!("ok" in norm)) return norm;
	if (env.ws.excluded(norm.path)) {
		return fail("excluded", `${norm.path} is excluded from review`);
	}
	const lang = languageOf(norm.path);
	const reason = lexicalReason(env, input.ref, lang);

	if (reason === undefined) {
		const raw = await attempt(() => env.backend.symbols(norm.path));
		if ("error" in raw) return raw;
		const items = (await insideHead(env, raw)).sort(byPathThenLine);
		return {
			...paginate(items, {
				...input,
				defaultLimit: DEFAULT_LIMIT,
				maxLimit: MAX_LIMIT,
				notes: pageNotes(env, undefined),
			}),
			precision: "semantic",
		};
	}

	const pattern = lang === undefined ? undefined : declarationPattern(lang);
	if (pattern === undefined) {
		return lexicalPage([], input, env, reason, {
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
	return lexicalPage(items, input, env, reason, found);
}

/** Find where `name` is declared: semantic with source text from the blob reader, or lexical candidates. */
export async function findSymbol(
	env: SymbolEnv,
	input: { name: string; ref: Ref; glob?: string } & Paging,
): Promise<SymbolPage<Declaration & { source: string }> | ToolError> {
	if (input.name.trim() === "") return fail("bad_args", "name is required");
	const glob = safeGlob(input.glob);
	if (!("ok" in glob)) return glob;
	const lang = glob.glob === undefined ? undefined : languageOf(glob.glob);
	const reason = lexicalReason(env, input.ref, lang);

	if (reason === undefined) {
		const raw = await attempt(() => env.backend.find(input.name, {}));
		if ("error" in raw) return raw;
		const globbed =
			glob.glob === undefined
				? raw
				: raw.filter((d) => globMatches(d.path, glob.glob as string));
		const decls = (await insideHead(env, globbed)).sort(byPathThenLine);
		const page = paginate(decls, {
			...input,
			defaultLimit: DEFAULT_LIMIT,
			maxLimit: MAX_LIMIT,
			notes: pageNotes(env, undefined),
		});
		const sourced = await attempt(() => withSources(env, page.items));
		if ("error" in sourced) return sourced;
		return {
			...page,
			items: sourced.items,
			notes: [...page.notes, ...sourced.notes],
			precision: "semantic",
		};
	}

	const word = `\\b${escapeRegex(input.name)}\\b`;
	const pattern =
		glob.glob !== undefined && lang === undefined
			? word
			: (declarationPattern(lang, input.name) ?? word);
	const found = await lexicalSearch(env, {
		pattern,
		ref: input.ref,
		glob: glob.glob,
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
	return lexicalPage(items, input, env, reason, found);
}

/** Find reference sites of `name`: semantic through the backend, or a word-boundary search in lexical mode. */
export async function findReferences(
	env: SymbolEnv,
	input: { name: string; ref: Ref; path?: string; glob?: string } & Paging,
): Promise<ReferencePage | ToolError> {
	if (input.name.trim() === "") return fail("bad_args", "name is required");
	const glob = safeGlob(input.glob);
	if (!("ok" in glob)) return glob;
	let declPath: string | undefined;
	if (input.path !== undefined) {
		const norm = normalizeRepoPath(input.path);
		if (!("ok" in norm)) return norm;
		declPath = norm.path;
	}
	const lang = languageOf(declPath ?? glob.glob ?? "");
	const reason = lexicalReason(env, input.ref, lang);

	if (reason === undefined) {
		const raw = await attempt(() =>
			env.backend.find(input.name, { path: declPath }),
		);
		if ("error" in raw) return raw;
		const decls = (await insideHead(env, raw)).filter(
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
				: await attempt(() => env.backend.references(only));
		if ("error" in sites) return sites;
		const globbed =
			glob.glob === undefined
				? sites
				: sites.filter((s) => globMatches(s.path, glob.glob as string));
		const items = (await insideHead(env, globbed)).sort(byPathThenLine);
		return {
			...paginate(items, {
				...input,
				defaultLimit: DEFAULT_LIMIT,
				maxLimit: MAX_LIMIT,
				notes: pageNotes(env, undefined),
			}),
			per_file: perFile(items),
			precision: "semantic",
		};
	}

	const found = await lexicalSearch(env, {
		pattern: `\\b${escapeRegex(input.name)}\\b`,
		ref: input.ref,
		glob: glob.glob,
	});
	if ("error" in found) return found;
	return {
		...lexicalPage(found.hits, input, env, reason, found),
		per_file: perFile(found.hits),
	};
}
