import type { Dirent } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { assertPositiveInt, assertSha, type CacheContext } from "./cache.js";
import { GitError, runGit } from "./git.js";
import { isErrno, type LockHandle, tryLock, withLock } from "./lock.js";

const WT_NAME_RE = /^wt-(\d+)$/;
const PYRIGHT_TEXT_RE = /pyright|\\u/i;
const MAX_PYPROJECT_BYTES = 1024 * 1024;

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

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
}

async function listIndexes(ctx: CacheContext): Promise<number[]> {
	let entries: string[];
	try {
		entries = await readdir(dirname(ctx.layout.wtDir(ctx.repoId, 1)));
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		throw error;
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
	} catch (error) {
		if (isErrno(error, "ENOENT")) return null;
		throw error;
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return null;
	}
	if (typeof parsed !== "object" || parsed === null) return null;
	const { lastPr, lastMergeBase, lastUsedAt } = parsed as Record<
		string,
		unknown
	>;
	return {
		lastPr: Number.isSafeInteger(lastPr) ? (lastPr as number) : null,
		lastMergeBase: typeof lastMergeBase === "string" ? lastMergeBase : null,
		lastUsedAt:
			typeof lastUsedAt === "number" && Number.isFinite(lastUsedAt)
				? lastUsedAt
				: 0,
	};
}

async function writeMeta(
	ctx: CacheContext,
	n: number,
	meta: WorktreeMeta,
): Promise<void> {
	const path = ctx.layout.wtMeta(ctx.repoId, n);
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.tmp`;
	try {
		await writeFile(tmp, JSON.stringify(meta));
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true }).catch(() => {});
		throw error;
	}
}

async function discardWorktree(ctx: CacheContext, n: number): Promise<void> {
	const { layout, env, repoId } = ctx;
	const gitDir = layout.cacheDir(repoId);
	const path = layout.wtDir(repoId, n);
	try {
		await runGit(["worktree", "remove", "--force", path], { gitDir, env });
	} catch (error) {
		if (!(error instanceof GitError)) throw error;
	}
	await rm(path, { recursive: true, force: true });
	await rm(layout.wtReady(repoId, n), { force: true });
	await rm(layout.wtMeta(repoId, n), { force: true });
	await rm(`${layout.wtMeta(repoId, n)}.tmp`, { force: true });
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
	} catch (error) {
		await discardWorktree(ctx, n).catch(() => {});
		throw error;
	}
	return { n, path };
}

async function nextIndex(ctx: CacheContext): Promise<number> {
	const indexes = await listIndexes(ctx);
	return (indexes.at(-1) ?? 0) + 1;
}

/**
 * Adds a worktree to the pool (spec section 7) at the next free index, under
 * the repo's pool lock. Checks out `sha` (the default branch tip) with `/.serena/` sparse-
 * excluded and writes the `.ready` marker last.
 */
export async function createWorktree(
	ctx: CacheContext,
	sha: string,
): Promise<{ n: number; path: string }> {
	return withLock(ctx.layout.lockDir, poolLockName(ctx), async () =>
		buildWorktree(ctx, await nextIndex(ctx), sha),
	);
}

async function releaseAfter<T>(
	handle: LockHandle,
	fn: () => Promise<T>,
): Promise<T> {
	let result: T;
	try {
		result = await fn();
	} catch (error) {
		await handle.release().catch(() => {});
		throw error;
	}
	await handle.release();
	return result;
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
			await releaseAfter(guard, () => discardWorktree(ctx, n));
		}
		candidates.sort(
			(a, b) =>
				affinity(a.meta, pr) - affinity(b.meta, pr) ||
				(a.meta?.lastUsedAt ?? 0) - (b.meta?.lastUsedAt ?? 0),
		);
		for (const { n } of candidates) {
			const handle = await tryLock(layout.lockDir, wtLockName(ctx, n));
			if (handle === null) continue;
			let ready: boolean;
			try {
				ready = await exists(layout.wtReady(repoId, n));
				if (!ready) {
					pooled--;
					await discardWorktree(ctx, n);
				}
			} catch (error) {
				await handle.release().catch(() => {});
				throw error;
			}
			if (ready) {
				return {
					n,
					path: layout.wtDir(repoId, n),
					release: () => handle.release(),
				};
			}
			await handle.release();
		}
		if (pooled >= max) return null;
		const n = await nextIndex(ctx);
		const handle = await tryLock(layout.lockDir, wtLockName(ctx, n));
		if (handle === null) return null;
		try {
			const wt = await buildWorktree(ctx, n, await defaultBranchSha(ctx));
			return { ...wt, release: () => handle.release() };
		} catch (error) {
			await handle.release().catch(() => {});
			throw error;
		}
	});
}

async function shouldDeletePyproject(
	full: string,
	entry: Dirent,
): Promise<boolean> {
	if (!entry.isFile()) return true;
	try {
		if ((await lstat(full)).size > MAX_PYPROJECT_BYTES) return true;
		return PYRIGHT_TEXT_RE.test(await readFile(full, "utf8"));
	} catch {
		return true;
	}
}

async function sanitizeUntrusted(dir: string, isRoot = true): Promise<void> {
	for (const entry of await readdir(dir, { withFileTypes: true })) {
		const full = join(dir, entry.name);
		if (entry.isDirectory()) {
			const skipped =
				entry.name === ".git" || (isRoot && entry.name === ".serena");
			if (!skipped) await sanitizeUntrusted(full, false);
			continue;
		}
		const lower = entry.name.toLowerCase();
		if (
			lower === "pyrightconfig.json" ||
			(lower === "pyproject.toml" && (await shouldDeletePyproject(full, entry)))
		) {
			await rm(full, { force: true });
		}
	}
}

/**
 * Per-PR update (spec section 7): force-checks out the head and cleans
 * untracked files, keeping `node_modules` and `.serena`. Call while holding the
 * worktree lease. On failure removes `.ready` and returns `worktree_broken`.
 * Untrusted runs delete every `pyrightconfig.json` and every `pyproject.toml`
 * that mentions pyright, uses a unicode escape, is a link, is unreadable or
 * exceeds 1 MB (fail closed: a language server could otherwise run
 * repo-controlled programs; only `.git` and the root `.serena` are skipped).
 * A non-git failure (for example EACCES while walking) throws, with `.ready`
 * already removed. `.ready` is removed first and rewritten only after
 * every step succeeded. Records the PR and merge-base for lease affinity.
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
): Promise<{ status: "ok" } | { status: "worktree_broken"; error: GitError }> {
	assertSha("headSha", a.headSha);
	assertSha("mergeBase", a.mergeBase);
	assertPositiveInt("PR number", a.prNumber);
	const { layout, env, repoId } = ctx;
	if (wt.path !== layout.wtDir(repoId, wt.n)) {
		throw new Error("worktree path does not match the layout path");
	}
	await rm(layout.wtReady(repoId, wt.n), { force: true });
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
	} catch (error) {
		if (error instanceof GitError)
			return { status: "worktree_broken", error: error };
		throw error;
	}
	await writeMeta(ctx, wt.n, {
		lastPr: a.prNumber,
		lastMergeBase: a.mergeBase,
		lastUsedAt: Date.now(),
	});
	await writeFile(layout.wtReady(repoId, wt.n), "");
	return { status: "ok" };
}
