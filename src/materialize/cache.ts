import { mkdir, rename, rm, stat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { GitError, runGit } from "./git.js";
import { withLock } from "./lock.js";
import type { Layout } from "./paths.js";

/** Everything needed to operate on one repo's blobless cache. */
export interface CacheContext {
	layout: Layout;
	env: Record<string, string>;
	repoId: number;
	url: string;
	defaultBranch: string;
}

const lockName = (ctx: CacheContext) => `${ctx.repoId}.git`;
const BRANCH_RE = /^[A-Za-z0-9._/-]+$/;

/** Throws unless `value` is a positive safe integer. */
export function assertPositiveInt(label: string, value: number): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`invalid ${label}: expected a positive integer`);
	}
}

function assertContext(ctx: CacheContext): void {
	assertPositiveInt("repoId", ctx.repoId);
	const branch = ctx.defaultBranch;
	if (
		!BRANCH_RE.test(branch) ||
		branch.startsWith("-") ||
		branch.startsWith("/") ||
		branch.includes("..")
	) {
		throw new Error(`invalid defaultBranch ${JSON.stringify(branch)}`);
	}
}

function assertNoCredentials(url: string): void {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		return;
	}
	const webScheme = parsed.protocol === "http:" || parsed.protocol === "https:";
	if (parsed.password !== "" || (webScheme && parsed.username !== "")) {
		throw new Error(
			"repository url must not embed credentials; pass them via the git env",
		);
	}
}

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (error instanceof Error && "code" in error && error.code === "ENOENT") {
			return false;
		}
		throw error;
	}
}

/**
 * Bootstraps the blobless bare cache for a repo (spec section 6). Idempotent;
 * the clone happens in a `.partial` dir and is renamed into place atomically.
 */
export async function ensureCache(ctx: CacheContext): Promise<void> {
	assertContext(ctx);
	assertNoCredentials(ctx.url);
	const { layout, env, repoId } = ctx;
	const cacheDir = layout.cacheDir(repoId);
	await withLock(layout.lockDir, lockName(ctx), async () => {
		if (await exists(join(cacheDir, "HEAD"))) return;
		await rm(cacheDir, { recursive: true, force: true });
		const partial = join(layout.tmpDir, `${repoId}.git.partial`);
		await mkdir(layout.tmpDir, { recursive: true });
		await rm(partial, { recursive: true, force: true });
		try {
			await runGit(
				[
					"-c",
					"transfer.fsckObjects=true",
					"clone",
					"--bare",
					"--filter=blob:none",
					"--no-tags",
					"--single-branch",
					"--branch",
					ctx.defaultBranch,
					"--",
					ctx.url,
					partial,
				],
				{ env },
			);
			const config: [string, string][] = [
				[
					"remote.origin.fetch",
					`+refs/heads/${ctx.defaultBranch}:refs/heads/${ctx.defaultBranch}`,
				],
				["gc.auto", "0"],
				["maintenance.auto", "false"],
				["fetch.writeCommitGraph", "true"],
				["core.symlinks", "false"],
				["core.hooksPath", "/dev/null"],
				["transfer.fsckObjects", "true"],
				["fetch.fsckObjects", "true"],
			];
			for (const [key, value] of config) {
				await runGit(["config", key, value], { gitDir: partial, env });
			}
			await mkdir(dirname(cacheDir), { recursive: true });
			await rename(partial, cacheDir);
		} catch (error) {
			await rm(partial, { recursive: true, force: true }).catch(() => {});
			throw error;
		}
	});
}

const prRef = (n: number, side: "head" | "base") => `refs/rb/pr/${n}/${side}`;

function fetchArgs(refspecs: string[]): string[] {
	return [
		"fetch",
		"--filter=blob:none",
		"--no-tags",
		"--no-write-fetch-head",
		"origin",
		...refspecs,
	];
}

const SHA_UNAVAILABLE_RE =
	/not our ref|couldn't find remote ref|unadvertised object|does not allow request for unadvertised|did not match any file/i;

const SHA_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;

/** Throws unless `value` is a 40 or 64 char lowercase hex object id. */
export function assertSha(label: string, value: string): void {
	if (!SHA_RE.test(value)) {
		throw new Error(`invalid ${label}: expected 40 or 64 lowercase hex chars`);
	}
}

/**
 * Fetches a PR's head and base by SHA into `refs/rb/pr/<n>/*` under the repo
 * lock. Requires `ensureCache` to have run first. If the head SHA cannot be
 * fetched, falls back to `refs/pull/<n>/head` and returns `stale` when it no
 * longer matches `headSha`.
 */
export async function fetchPr(
	ctx: CacheContext,
	pr: { number: number; headSha: string; baseSha: string },
): Promise<{ status: "ok" } | { status: "stale" }> {
	assertContext(ctx);
	assertPositiveInt("PR number", pr.number);
	assertSha("headSha", pr.headSha);
	assertSha("baseSha", pr.baseSha);
	const { layout, env } = ctx;
	const gitDir = layout.cacheDir(ctx.repoId);
	const head = prRef(pr.number, "head");
	const base = prRef(pr.number, "base");
	return withLock(layout.lockDir, lockName(ctx), async () => {
		const stale = async () => {
			await runGit(["update-ref", "-d", head], { gitDir, env });
			await runGit(["update-ref", "-d", base], { gitDir, env });
			return { status: "stale" } as const;
		};
		let firstError: GitError;
		try {
			await runGit(
				fetchArgs([`+${pr.headSha}:${head}`, `+${pr.baseSha}:${base}`]),
				{ gitDir, env },
			);
			return { status: "ok" } as const;
		} catch (error) {
			if (
				!(error instanceof GitError) ||
				!SHA_UNAVAILABLE_RE.test(error.stderr)
			) {
				throw error;
			}
			firstError = error;
		}
		try {
			await runGit(
				fetchArgs([
					`+refs/pull/${pr.number}/head:${head}`,
					`+${pr.baseSha}:${base}`,
				]),
				{ gitDir, env },
			);
		} catch (error) {
			if (!(error instanceof GitError)) throw error;
			if (
				error.stderr.includes("couldn't find remote ref") &&
				error.stderr.includes(`refs/pull/${pr.number}/head`)
			) {
				return stale();
			}
			error.message = `${error.message} (first attempt: ${firstError.message})`;
			throw error;
		}
		const { stdout } = await runGit(["rev-parse", head], { gitDir, env });
		return stdout.toString("utf8").trim() === pr.headSha
			? ({ status: "ok" } as const)
			: stale();
	});
}

/** Returns the first merge-base of the two commits, or null when there is none. */
export async function resolveMergeBase(
	ctx: CacheContext,
	baseSha: string,
	headSha: string,
): Promise<string | null> {
	assertContext(ctx);
	assertSha("baseSha", baseSha);
	assertSha("headSha", headSha);
	try {
		const { stdout } = await runGit(["merge-base", baseSha, headSha], {
			gitDir: ctx.layout.cacheDir(ctx.repoId),
			env: ctx.env,
		});
		const mergeBase = stdout.toString("utf8").trim();
		if (!mergeBase) {
			throw new Error(
				`git merge-base ${baseSha} ${headSha} succeeded with empty output`,
			);
		}
		return mergeBase;
	} catch (error) {
		if (
			error instanceof GitError &&
			error.exitCode === 1 &&
			error.stderr.trim() === ""
		) {
			return null;
		}
		throw error;
	}
}
