import { posix } from "node:path";
import { parse as parseYaml } from "yaml";
import { TRUNCATED_MARK } from "./git-runner.js";
import { describePortError } from "./github-port.js";
import { globMatches } from "./glob-match.js";
import { normalizeRepoPath } from "./paths.js";
import type { GitRunner } from "./tool-set.js";
import type { BlobReader, ToolError } from "./types.js";

const MAX_PATHS = 20;
const MAX_BLOCK_BYTES = 8 * 1024;
const MAX_TOTAL_BYTES = 32 * 1024;
const MAX_IMPORT_HOPS = 4;
const FAMILY_DIRS = [".claude/rules", ".github/instructions", ".cursor/rules"];
const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const FENCE = /^(```|~~~)[\s\S]*?^\1/gm;
const CODE_SPAN = /`[^`\n]*`/g;
const IMPORT = /(?<![\w@])@([^\s)\]>"'`]+)/g;

export interface InstructionBlock {
	source: string;
	rule: string;
	text: string;
}

export interface InstructionRef {
	source: string;
	rule: string;
}

export interface AgentInstructionsResult {
	results: { path: string; blocks: InstructionRef[] }[];
	sources: { source: string; text: string; truncated: boolean }[];
	skipped: { source: string; reason: string }[];
	truncated: boolean;
	items: { path: string; line: number; end: number }[];
}

interface Frontmatter {
	data: Record<string, unknown>;
	valid: boolean;
}

function frontmatter(text: string): Frontmatter {
	const match = FRONTMATTER.exec(text);
	if (match === null) return { data: {}, valid: true };
	try {
		const parsed: unknown = parseYaml(match[1] ?? "");
		if (parsed === null || parsed === undefined) {
			return { data: {}, valid: true };
		}
		if (typeof parsed === "object" && !Array.isArray(parsed)) {
			return { data: parsed as Record<string, unknown>, valid: true };
		}
		return { data: {}, valid: false };
	} catch {
		return { data: {}, valid: false };
	}
}

function splitCommas(value: string): string[] {
	const parts: string[] = [];
	let depth = 0;
	let start = 0;
	for (let i = 0; i < value.length; i++) {
		const c = value.charAt(i);
		if (c === "{") depth++;
		else if (c === "}") depth = Math.max(0, depth - 1);
		else if (c === "," && depth === 0) {
			parts.push(value.slice(start, i));
			start = i + 1;
		}
	}
	parts.push(value.slice(start));
	return parts.map((p) => p.trim()).filter((p) => p !== "");
}

function globList(value: unknown): string[] {
	if (typeof value === "string") return splitCommas(value);
	if (Array.isArray(value)) {
		return value.flatMap((v) => (typeof v === "string" ? splitCommas(v) : []));
	}
	return [];
}

export function cutBytes(text: string, limit: number): string {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.length <= limit) return text;
	return buffer.subarray(0, limit).toString("utf8").replace(/�+$/, "");
}

function ancestors(path: string): string[] {
	const dirs = [""];
	const segments = path.split("/").slice(0, -1);
	for (let i = 1; i <= segments.length; i++) {
		dirs.push(segments.slice(0, i).join("/"));
	}
	return dirs.reverse();
}

const inDir = (dir: string, name: string): string =>
	dir === "" ? name : `${dir}/${name}`;

const FILE_LIKE_EXTENSION =
	/\.(?:md|mdc|mdx|txt|json|jsonc|yaml|yml|toml|ts|tsx|js|mjs|py|sh|rs|go)$/i;
const FILE_EXTENSION = /\.[A-Za-z0-9]+$/;
const EXPLICIT_PATH = /^(?:\.{1,2}\/|\/|~)/;

function looksLikeFile(target: string): boolean {
	if (EXPLICIT_PATH.test(target)) return true;
	const last = target.split("/").at(-1) ?? "";
	if (!FILE_EXTENSION.test(last)) return false;
	return target.includes("/") || FILE_LIKE_EXTENSION.test(last);
}

function importTargets(text: string): string[] {
	const stripped = text.replaceAll(FENCE, "").replaceAll(CODE_SPAN, "");
	const targets: string[] = [];
	for (const match of stripped.matchAll(IMPORT)) {
		const target = (match[1] ?? "").replace(/[.,;:!?]+$/, "");
		if (looksLikeFile(target)) targets.push(target);
	}
	return targets;
}

interface Resolver {
	blocksFor(path: string): Promise<InstructionBlock[]>;
	skipped: Map<string, { source: string; reason: string }>;
	skip(source: string, reason: string): void;
}

function createResolver(
	blobs: BlobReader,
	git: GitRunner | undefined,
	signal: AbortSignal | undefined,
	report: ((detail: string) => void) | undefined,
): Resolver {
	const skipped = new Map<string, { source: string; reason: string }>();
	const cache = new Map<string, Promise<string | undefined>>();
	let tree: Promise<string[] | undefined> | undefined;

	const skip = (source: string, reason: string): void => {
		skipped.set(`${source}\0${reason}`, { source, reason });
	};

	function read(
		path: string,
		reportMissing: boolean,
	): Promise<string | undefined> {
		const key = `${reportMissing ? "r" : "p"}:${path}`;
		let hit = cache.get(key);
		if (hit === undefined) {
			hit = blobs.read("base", path, signal).then((blob) => {
				if (blob.kind === "text") return blob.text;
				if (blob.kind === "missing") {
					if (reportMissing) skip(path, "missing at base");
				} else if (blob.kind === "too_large") {
					skip(path, `file too large to read (${blob.bytes} bytes)`);
				} else {
					skip(path, `${blob.kind} file is not readable text`);
				}
				return undefined;
			});
			cache.set(key, hit);
		}
		return hit;
	}

	function listTree(): Promise<string[] | undefined> {
		if (git === undefined) {
			for (const dir of FAMILY_DIRS) {
				skip(
					dir,
					"directory discovery needs a git checkout, which is not available",
				);
			}
			return Promise.resolve(undefined);
		}
		tree ??= git
			.run(
				[
					"ls-tree",
					"-r",
					"-z",
					"--name-only",
					git.baseSha,
					"--",
					...FAMILY_DIRS,
				],
				signal === undefined ? undefined : { signal },
			)
			.then((out) => {
				if (out.endsWith(TRUNCATED_MARK)) {
					skip(
						"directory listing",
						"listing was cut short, some rule files may be missing",
					);
				}
				return out
					.replace(TRUNCATED_MARK, "")
					.split("\0")
					.filter((p) => p !== "")
					.sort();
			})
			.catch((error: unknown) => {
				if (signal?.aborted) throw error;
				report?.(describePortError(error));
				for (const dir of FAMILY_DIRS) {
					skip(dir, "directory listing failed");
				}
				return undefined;
			});
		return tree;
	}

	async function withImports(
		source: string,
		rule: string,
		text: string,
		seen: Set<string>,
		hop: number,
	): Promise<InstructionBlock[]> {
		if (seen.has(source)) return [];
		seen.add(source);
		const blocks: InstructionBlock[] = [{ source, rule, text }];
		if (hop >= MAX_IMPORT_HOPS) return blocks;
		for (const target of importTargets(text)) {
			if (target.startsWith("~") || target.startsWith("/")) {
				skip(target, "import outside the repository is not read");
				continue;
			}
			const resolved = normalizeRepoPath(
				posix.join(posix.dirname(source), target),
			);
			if (!("ok" in resolved)) {
				skip(target, `import path rejected: ${resolved.message}`);
				continue;
			}
			if (seen.has(resolved.path)) continue;
			const imported = await read(resolved.path, true);
			if (imported === undefined) continue;
			blocks.push(
				...(await withImports(
					resolved.path,
					`@import from ${source}`,
					imported,
					seen,
					hop + 1,
				)),
			);
		}
		return blocks;
	}

	async function agentsBlocks(
		path: string,
		seen: Set<string>,
	): Promise<InstructionBlock[]> {
		const out: InstructionBlock[] = [];
		const dirs = ancestors(path);
		const found: { dir: string; files: [string, string][] }[] = [];
		for (const dir of dirs) {
			const files: [string, string][] = [];
			for (const name of ["AGENTS.override.md", "AGENTS.md"]) {
				const text = await read(inDir(dir, name), false);
				if (text !== undefined) files.push([inDir(dir, name), text]);
			}
			if (files.length > 0) found.push({ dir, files });
		}
		const nearest = found[0];
		const root = found.find((f) => f.dir === "");
		const picks: { label: string; entry: (typeof found)[number] }[] = [];
		if (nearest !== undefined) {
			picks.push({
				label: nearest.dir === "" ? "root" : "nearest",
				entry: nearest,
			});
		}
		if (root !== undefined && root !== nearest) {
			picks.push({ label: "root", entry: root });
		}
		for (const { label, entry } of picks) {
			for (const [source, text] of entry.files) {
				if (seen.has(source)) continue;
				seen.add(source);
				const kind = source.endsWith("override.md")
					? "AGENTS.override.md"
					: "AGENTS.md";
				out.push({ source, rule: `${label} ${kind}`, text });
			}
		}
		return out;
	}

	async function hierarchy(
		path: string,
		name: string,
		seen: Set<string>,
		imports: boolean,
	): Promise<InstructionBlock[]> {
		const out: InstructionBlock[] = [];
		for (const dir of ancestors(path)) {
			const source = inDir(dir, name);
			const text = await read(source, false);
			if (text === undefined) continue;
			const rule = `${dir === "" ? "root" : "ancestor"} ${name}`;
			if (imports)
				out.push(...(await withImports(source, rule, text, seen, 0)));
			else if (!seen.has(source)) {
				seen.add(source);
				out.push({ source, rule, text });
			}
		}
		return out;
	}

	async function family(
		path: string,
		seen: Set<string>,
		dir: string,
		select: (file: string) => boolean,
		applies: (fm: Frontmatter, text: string) => string | undefined,
	): Promise<InstructionBlock[]> {
		const files = (await listTree())?.filter(
			(f) => f.startsWith(`${dir}/`) && select(f),
		);
		const out: InstructionBlock[] = [];
		for (const source of files ?? []) {
			if (seen.has(source)) continue;
			const text = await read(source, true);
			if (text === undefined) continue;
			const fm = frontmatter(text);
			if (!fm.valid) {
				skip(
					source,
					"frontmatter is not a YAML mapping, so its scope is unknown",
				);
				continue;
			}
			const rule = applies(fm, path);
			if (rule === undefined) continue;
			seen.add(source);
			out.push({ source, rule, text });
		}
		return out;
	}

	const matching = (globs: string[], path: string): string | undefined =>
		globs.find((g) => globMatches(path, g));

	return {
		skipped,
		skip,
		async blocksFor(path) {
			const seen = new Set<string>();
			const out: InstructionBlock[] = [];
			out.push(...(await agentsBlocks(path, seen)));
			out.push(...(await hierarchy(path, "CLAUDE.md", seen, true)));
			out.push(
				...(await family(
					path,
					seen,
					".claude/rules",
					(f) => f.endsWith(".md"),
					(fm, p) => {
						const globs = globList(fm.data.paths);
						if (globs.length === 0) return "no paths: filter, always applies";
						const hit = matching(globs, p);
						return hit === undefined ? undefined : `paths: ${hit}`;
					},
				)),
			);
			out.push(...(await hierarchy(path, "GEMINI.md", seen, false)));
			const copilot = ".github/copilot-instructions.md";
			const copilotText = await read(copilot, false);
			if (copilotText !== undefined && !seen.has(copilot)) {
				seen.add(copilot);
				out.push({
					source: copilot,
					rule: "repository-wide Copilot instructions",
					text: copilotText,
				});
			}
			out.push(
				...(await family(
					path,
					seen,
					".github/instructions",
					(f) => f.endsWith(".instructions.md") && f.split("/").length === 3,
					(fm, p) => {
						const hit = matching(globList(fm.data.applyTo), p);
						return hit === undefined ? undefined : `applyTo: ${hit}`;
					},
				)),
			);
			out.push(
				...(await family(
					path,
					seen,
					".cursor/rules",
					(f) => f.endsWith(".mdc") && f.split("/").length === 3,
					(fm, p) => {
						if (fm.data.alwaysApply === true) return "alwaysApply";
						const hit = matching(globList(fm.data.globs), p);
						return hit === undefined ? undefined : `globs: ${hit}`;
					},
				)),
			);
			return out;
		},
	};
}

/**
 * Resolve the agent-instruction blocks that apply to each changed path on the base ref, in
 * precedence order. Text is returned verbatim and never interpreted. Single named files are probed
 * through `blobs`; the `.claude/rules`, `.github/instructions` and `.cursor/rules` families are
 * listed with `git ls-tree` and skipped with a reason when no `git` runner is given.
 */
export async function runAgentInstructions(
	blobs: BlobReader,
	paths: string[],
	signal?: AbortSignal,
	git?: GitRunner,
	report?: (detail: string) => void,
): Promise<AgentInstructionsResult | ToolError> {
	if (paths.length === 0 || paths.length > MAX_PATHS) {
		return {
			error: "bad_args",
			message: `pass between 1 and ${MAX_PATHS} paths`,
		};
	}
	const resolver = createResolver(blobs, git, signal, report);
	const results: AgentInstructionsResult["results"] = [];
	const sourceTexts = new Map<string, { text: string; truncated: boolean }>();
	const dropped = new Set<string>();
	let total = 0;
	let truncated = false;
	for (const raw of paths) {
		const normalized = normalizeRepoPath(raw);
		if (!("ok" in normalized)) {
			resolver.skip(raw, `bad path: ${normalized.message}`);
			results.push({ path: raw, blocks: [] });
			continue;
		}
		const blocks: InstructionRef[] = [];
		for (const block of await resolver.blocksFor(normalized.path)) {
			if (!sourceTexts.has(block.source)) {
				const room = MAX_TOTAL_BYTES - total;
				if (room <= 0) {
					truncated = true;
					if (!dropped.has(block.source)) {
						dropped.add(block.source);
						resolver.skip(
							block.source,
							"omitted: instruction budget exhausted",
						);
					}
					continue;
				}
				const text = cutBytes(block.text, Math.min(MAX_BLOCK_BYTES, room));
				const cut = text.length < block.text.length;
				if (cut) truncated = true;
				total += Buffer.byteLength(text, "utf8");
				sourceTexts.set(block.source, { text, truncated: cut });
			}
			blocks.push({ source: block.source, rule: block.rule });
		}
		results.push({ path: normalized.path, blocks });
	}
	const sources = [...sourceTexts].map(([source, entry]) => ({
		source,
		...entry,
	}));
	return {
		results,
		sources,
		skipped: [...resolver.skipped.values()],
		truncated,
		items: sources.map(({ source, text }) => ({
			path: source,
			line: 1,
			end: text.split("\n").length,
		})),
	};
}
