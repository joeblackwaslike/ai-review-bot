import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, rm } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { isolatedEnv } from "../reviewer-tools/git-env.js";
import type { CheckoutHandle } from "./strategy.js";

const execFileAsync = promisify(execFile);

export type GitRunner = (
	args: string[],
	cwd?: string,
) => Promise<{ stdout: string }>;

export interface CheckoutUnavailable {
	unavailable: true;
	reason: string;
}

export interface CheckoutOptions {
	owner: string;
	repo: string;
	baseSha: string;
	headSha: string;
	cacheDir?: string | undefined;
	git?: GitRunner | undefined;
	remoteUrl?: ((owner: string, repo: string) => Promise<string>) | undefined;
}

export function isCheckoutUnavailable(
	value: unknown,
): value is CheckoutUnavailable {
	return (
		typeof value === "object" &&
		value !== null &&
		(value as { unavailable?: unknown }).unavailable === true
	);
}

const defaultGit: GitRunner = async (args, cwd) => {
	const { stdout } = await execFileAsync(
		"git",
		["-c", "core.hooksPath=/dev/null", ...args],
		{ cwd, maxBuffer: 16 * 1024 * 1024 },
	);
	return { stdout };
};

async function defaultRemoteUrl(owner: string, repo: string): Promise<string> {
	const { stdout } = await execFileAsync("gh", [
		"repo",
		"view",
		`${owner}/${repo}`,
		"--json",
		"url",
		"--jq",
		".url",
	]);
	return stdout.trim();
}

function cacheRoot(override?: string): string {
	return (
		override ??
		process.env.AI_REVIEW_CHECKOUT_DIR ??
		join(homedir(), ".ai-review", "checkouts")
	);
}

/** Where the cached bare clone of `owner/repo` lives. */
export function bareCloneDir(
	owner: string,
	repo: string,
	cacheDir?: string,
): string {
	return join(cacheRoot(cacheDir), owner, `${repo}.git`);
}

const SHA = /^[0-9a-f]{40}$/;
const NAME = /^(?!\.+$)[\w.-]+$/;

/**
 * Every file path of `headSha` in the cached bare clone of `owner/repo`, read with
 * `git ls-tree -z` so odd path characters come back unquoted. Throws a message naming the
 * repository and commit when the listing fails.
 */
export async function listHeadTree(
	owner: string,
	repo: string,
	headSha: string,
	cacheDir?: string,
): Promise<string[]> {
	if (!NAME.test(owner) || !NAME.test(repo))
		throw new Error(`invalid owner or repo "${owner}/${repo}"`);
	if (!SHA.test(headSha))
		throw new Error(
			`invalid head sha "${headSha}": expected 40 hex characters`,
		);
	try {
		const { stdout } = await execFileAsync(
			"git",
			["ls-tree", "-r", "-z", "--name-only", "--", headSha],
			{
				cwd: bareCloneDir(owner, repo, cacheDir),
				env: isolatedEnv(),
				maxBuffer: 64 * 1024 * 1024,
			},
		);
		return stdout.split("\0").filter(Boolean);
	} catch (error) {
		throw new Error(
			`could not list ${owner}/${repo} at ${headSha}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
}

const message = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);

async function exists(path: string): Promise<boolean> {
	try {
		await access(path);
		return true;
	} catch {
		return false;
	}
}

/**
 * Runs `fn` against a read-only worktree of the repository at `headSha`. The bare clone is
 * cached and reused; the worktree is removed when `fn` returns or throws. A commit that
 * cannot be fetched yields `{unavailable: true, reason}` instead of throwing. Nothing in the
 * checkout is ever executed.
 */
export async function withCheckout<T>(
	opts: CheckoutOptions,
	fn: (handle: CheckoutHandle) => Promise<T>,
): Promise<T | CheckoutUnavailable> {
	const git = opts.git ?? defaultGit;
	const bare = bareCloneDir(opts.owner, opts.repo, opts.cacheDir);

	try {
		if (!(await exists(bare))) {
			await mkdir(dirname(bare), { recursive: true });
			const url = await (opts.remoteUrl ?? defaultRemoteUrl)(
				opts.owner,
				opts.repo,
			);
			await git(["clone", "--bare", url, bare]);
		}
	} catch (error) {
		return { unavailable: true, reason: `clone failed: ${message(error)}` };
	}

	for (const [label, sha] of [
		["head", opts.headSha],
		["base", opts.baseSha],
	] as const) {
		try {
			await git(["cat-file", "-e", `${sha}^{commit}`], bare);
		} catch {
			try {
				await git(["fetch", "origin", sha], bare);
				await git(["cat-file", "-e", `${sha}^{commit}`], bare);
			} catch (error) {
				return {
					unavailable: true,
					reason: `${label} commit ${sha} not fetchable: ${message(error)}`,
				};
			}
		}
	}

	const scratch = await mkdtemp(join(tmpdir(), "ai-review-wt-"));
	const tree = join(scratch, "tree");
	try {
		try {
			await git(["worktree", "add", "--detach", tree, opts.headSha], bare);
			await execFileAsync("chmod", ["-R", "a-w", tree]);
		} catch (error) {
			return {
				unavailable: true,
				reason: `worktree failed: ${message(error)}`,
			};
		}
		return await fn({
			path: tree,
			baseSha: opts.baseSha,
			headSha: opts.headSha,
		});
	} finally {
		await execFileAsync("chmod", ["-R", "u+w", scratch]).catch(() => {});
		await git(["worktree", "remove", "--force", tree], bare).catch(() => {});
		await rm(scratch, { recursive: true, force: true });
		await git(["worktree", "prune"], bare).catch(() => {});
	}
}
