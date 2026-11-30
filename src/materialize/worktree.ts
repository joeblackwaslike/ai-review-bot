import {
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { GitError, runGit } from "./git.js";
import { tryLock, withLock } from "./lock.js";

const WT_NAME_RE = /^wt-(\d+)$/;
const PYRIGHT_TABLES = ["tool.pyright", "tool.basedpyright"];
const SKIPPED_DIRS = new Set([".git", "node_modules", ".serena"]);
const TABLE_HEADER_RE = /^\[\[?([^\]]+)\]\]?\s*(?:#.*)?$/;

interface WorktreeMeta {
	lastPr: number | null;
	lastMergeBase: string | null;
	lastUsedAt: number;
}

interface WorktreeRef {
	n: number;
	path: string;
}

const poolLockName = (ctx: CacheContext) => `${ctx.repoId}.pool`;
const wtLockName = (ctx: CacheContext, n: number) => `${ctx.repoId}.wt-${n}`;

function assertPositiveInt(label: string, value: number): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`invalid ${label}: expected a positive integer`);
	}
}

function isErrno(err: unknown, code: string): boolean {
	return err instanceof Error && "code" in err && err.code === code;
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (err) {
		if (isErrno(err, "ENOENT")) return false;
		throw err;
	}
}

async function listIndexes(ctx: CacheContext): Promise<number[]> {
	let entries: string[];
	try {
		entries = await readdir(dirname(ctx.layout.wtDir(ctx.repoId, 1)));
	} catch (err) {
		if (isErrno(err, "ENOENT")) return [];
		throw err;
	}
	return entries
		.map((name) => WT_NAME_RE.exec(name))
		.filter((m): m is RegExpExecArray => m !== null)
		.map((m) => Number(m[1]))
		.filter((n) => Number.isSafeInteger(n) && n > 0)
		.sort((a, b) => a - b);
}

async function readMeta(
	ctx: CacheContext,
	n: number,
): Promise<WorktreeMeta | null> {
	let raw: string;
	try {
		raw = await readFile(ctx.layout.wtMeta(ctx.repoId, n), "utf8");
	} catch (err) {
		if (isErrno(err, "ENOENT")) return null;
		throw err;
	}
	try {
		const parsed: Partial<WorktreeMeta> = JSON.parse(raw);
		return {
			lastPr: typeof parsed.lastPr === "number" ? parsed.lastPr : null,
			lastMergeBase:
				typeof parsed.lastMergeBase === "string" ? parsed.lastMergeBase : null,
			lastUsedAt: typeof parsed.lastUsedAt === "number" ? parsed.lastUsedAt : 0,
		};
	} catch {
		return null;
	}
}

async function writeMeta(
	ctx: CacheContext,
	n: number,
	meta: WorktreeMeta,
): Promise<void> {
	const path = ctx.layout.wtMeta(ctx.repoId, n);
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	await writeFile(tmp, JSON.stringify(meta));
	await rename(tmp, path);
}

async function discardWorktree(ctx: CacheContext, n: number): Promise<void> {
	const { layout, env, repoId } = ctx;
	const gitDir = layout.cacheDir(repoId);
	const path = layout.wtDir(repoId, n);
	try {
		await runGit(["worktree", "remove", "--force", path], { gitDir, env });
	} catch (err) {
		if (!(err instanceof GitError)) throw err;
	}
	await rm(path, { recursive: true, force: true });
	await rm(layout.wtReady(repoId, n), { force: true });
	await rm(layout.wtMeta(repoId, n), { force: true });
	await runGit(["worktree", "prune"], { gitDir, env });
}

async function buildWorktree(
	ctx: CacheContext,
	n: number,
	sha: string,
): Promise<WorktreeRef> {
	assertSha("defaultBranchSha", sha);
	const { layout, env, repoId } = ctx;
	const path = layout.wtDir(repoId, n);
	await discardWorktree(ctx, n);
	await mkdir(dirname(path), { recursive: true });
	try {
		await runGit(["worktree", "add", "--no-checkout", "--detach", path, sha], {
			gitDir: layout.cacheDir(repoId),
			env,
		});
		await runGit(["sparse-checkout", "set", "--no-cone", "/*", "!/.serena/"], {
			cwd: path,
			env,
		});
		await runGit(["checkout", "--detach", sha], { cwd: path, env });
		await writeFile(layout.wtReady(repoId, n), "");
	} catch (err) {
		await discardWorktree(ctx, n).catch(() => {});
		throw err;
	}
	return { n, path };
}

async function nextIndex(ctx: CacheContext): Promise<number> {
	const indexes = await listIndexes(ctx);
	return (indexes.at(-1) ?? 0) + 1;
}

/**
 * Adds a worktree to the pool (spec section 7) at the next free index, under
 * the repo's pool lock. Checks out `defaultBranchSha` with `/.serena/` sparse-
 * excluded and writes the `.ready` marker last.
 */
export async function createWorktree(
	ctx: CacheContext,
	defaultBranchSha: string,
): Promise<{ n: number; path: string }> {
	return withLock(ctx.layout.lockDir, poolLockName(ctx), async () =>
		buildWorktree(ctx, await nextIndex(ctx), defaultBranchSha),
	);
}

async function defaultBranchSha(ctx: CacheContext): Promise<string> {
	const { stdout } = await runGit(
		["rev-parse", "--verify", `refs/heads/${ctx.defaultBranch}^{commit}`],
		{ gitDir: ctx.layout.cacheDir(ctx.repoId), env: ctx.env },
	);
	return stdout.toString("utf8").trim();
}

function affinity(
	meta: WorktreeMeta | null,
	pr: { number: number; mergeBase: string },
): number {
	if (meta?.lastPr === pr.number) return 0;
	if (meta?.lastMergeBase === pr.mergeBase) return 1;
	return 2;
}

/**
 * Leases a free, ready worktree for a PR, or creates one while the pool is
 * below `max`; returns null when every worktree is held. Worktrees without
 * `.ready` are discarded. Preference: last served this PR number, then same
 * merge-base, then least recently used. The per-worktree lock is the lease
 * and is held until `release`.
 */
export async function leaseWorktree(
	ctx: CacheContext,
	pr: { number: number; mergeBase: string },
	max: number,
): Promise<{
	n: number;
	path: string;
	release(): Promise<void>;
} | null> {
	assertPositiveInt("max", max);
	assertPositiveInt("PR number", pr.number);
	assertSha("mergeBase", pr.mergeBase);
	const { layout, repoId } = ctx;
	return withLock(layout.lockDir, poolLockName(ctx), async () => {
		const candidates: { n: number; meta: WorktreeMeta | null }[] = [];
		let pooled = 0;
		for (const n of await listIndexes(ctx)) {
			if (await exists(layout.wtReady(repoId, n))) {
				pooled++;
				candidates.push({ n, meta: await readMeta(ctx, n) });
				continue;
			}
			const guard = await tryLock(layout.lockDir, wtLockName(ctx, n));
			if (guard === null) {
				pooled++;
				continue;
			}
			try {
				await discardWorktree(ctx, n);
			} finally {
				await guard.release();
			}
		}
		candidates.sort(
			(a, b) =>
				affinity(a.meta, pr) - affinity(b.meta, pr) ||
				(a.meta?.lastUsedAt ?? 0) - (b.meta?.lastUsedAt ?? 0),
		);
		for (const { n } of candidates) {
			const handle = await tryLock(layout.lockDir, wtLockName(ctx, n));
			if (handle !== null) {
				return {
					n,
					path: layout.wtDir(repoId, n),
					release: () => handle.release(),
				};
			}
		}
		if (pooled >= max) return null;
		const n = await nextIndex(ctx);
		const handle = await tryLock(layout.lockDir, wtLockName(ctx, n));
		if (handle === null) return null;
		try {
			const wt = await buildWorktree(ctx, n, await defaultBranchSha(ctx));
			return { ...wt, release: () => handle.release() };
		} catch (err) {
			await handle.release().catch(() => {});
			throw err;
		}
	});
}

function normalizeKey(raw: string): string {
	return raw.replace(/["'\s]/g, "");
}

function isPyrightName(name: string): boolean {
	return PYRIGHT_TABLES.some((t) => name === t || name.startsWith(`${t}.`));
}

function bracketDelta(line: string): number {
	const bare = line
		.replace(/"(?:[^"\\]|\\.)*"|'[^']*'/g, "")
		.replace(/#.*$/, "");
	let delta = 0;
	for (const ch of bare) {
		if (ch === "[" || ch === "{") delta++;
		else if (ch === "]" || ch === "}") delta--;
	}
	return delta;
}

/**
 * Removes the `[tool.pyright]` and `[tool.basedpyright]` tables (including
 * sub-tables, dotted keys and multi-line values) from pyproject.toml text.
 * Line-based, not a TOML parser: multi-line strings are not tracked, so a
 * line inside one that looks like a table header is misread.
 */
export function stripPyrightTables(toml: string): string {
	const out: string[] = [];
	let table = "";
	let dropTable = false;
	let depth = 0;
	let dropStatement = false;
	for (const raw of toml.split(/(?<=\n)/)) {
		const line = raw.trim();
		if (depth > 0) {
			depth += bracketDelta(line);
			if (!dropStatement) out.push(raw);
			continue;
		}
		const header = TABLE_HEADER_RE.exec(line);
		if (header) {
			table = normalizeKey(header[1] ?? "");
			dropTable = isPyrightName(table);
			if (!dropTable) out.push(raw);
			continue;
		}
		const eq = line.indexOf("=");
		const key = eq > 0 ? normalizeKey(line.slice(0, eq)) : "";
		dropStatement =
			dropTable ||
			(key !== "" && isPyrightName(table === "" ? key : `${table}.${key}`));
		depth = Math.max(0, bracketDelta(eq > 0 ? line.slice(eq + 1) : line));
		if (!dropStatement) out.push(raw);
	}
	return out.join("");
}

async function sanitizeUntrusted(dir: string): Promise<void> {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (!SKIPPED_DIRS.has(entry.name)) await sanitizeUntrusted(full);
		} else if (entry.isFile() && entry.name === "pyrightconfig.json") {
			await rm(full, { force: true });
		} else if (entry.isFile() && entry.name === "pyproject.toml") {
			const before = await readFile(full, "utf8");
			const after = stripPyrightTables(before);
			if (after !== before) await writeFile(full, after);
		}
	}
}

/**
 * Per-PR update (spec section 7): force-checks out the head and cleans
 * untracked files, keeping `node_modules` and `.serena`. Call while holding the
 * worktree lease. On failure removes `.ready` and returns `worktree_broken`.
 * Untrusted runs also lose pyright config that could make a language server
 * run repo-controlled programs. Records the PR and merge-base for lease affinity.
 */
export async function updateWorktree(
	wt: { n: number; path: string },
	ctx: CacheContext,
	a: {
		headSha: string;
		mergeBase: string;
		prNumber: number;
		untrusted: boolean;
	},
): Promise<"ok" | "worktree_broken"> {
	assertSha("headSha", a.headSha);
	assertSha("mergeBase", a.mergeBase);
	assertPositiveInt("PR number", a.prNumber);
	const { layout, env, repoId } = ctx;
	if (wt.path !== layout.wtDir(repoId, wt.n)) {
		throw new Error("worktree path does not match the layout path");
	}
	try {
		await runGit(["checkout", "--detach", "--force", a.headSha], {
			cwd: wt.path,
			env,
		});
		await runGit(["clean", "-ffdx", "-e", "node_modules", "-e", ".serena"], {
			cwd: wt.path,
			env,
		});
		if (a.untrusted) await sanitizeUntrusted(wt.path);
	} catch (err) {
		await rm(layout.wtReady(repoId, wt.n), { force: true });
		if (err instanceof GitError) return "worktree_broken";
		throw err;
	}
	await writeMeta(ctx, wt.n, {
		lastPr: a.prNumber,
		lastMergeBase: a.mergeBase,
		lastUsedAt: Date.now(),
	});
	return "ok";
}
