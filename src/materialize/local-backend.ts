import { mkdir, readdir, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { clearLockDir, isErrno, tryLock } from "./lock.js";
import { type Layout, layoutFor } from "./paths.js";

const BOT_GITCONFIG = "[core]\n\thooksPath = /dev/null\n";

/** How a PR is materialized for review in local watch mode. */
export type LocalReviewMode = "worktree" | "vercel" | "blob-only";

/**
 * macOS settings worth applying to the materialization root. `tmutil` changes
 * are a user action, so the backend only lists them.
 */
export const RECOMMENDED_MACOS_SETTINGS: readonly string[] = [
	"tmutil addexclusion <root>",
	"keep <root> out of iCloud Drive and other synced folders",
];

/** Trusted PRs get a worktree; untrusted ones go to Vercel when configured, else blob reads only. */
export function localReviewMode(
	trust: "trusted" | "untrusted",
	vercelConfigured: boolean,
): LocalReviewMode {
	if (trust === "trusted") return "worktree";
	return vercelConfigured ? "vercel" : "blob-only";
}

/** Running local backend; `stop` releases the watch lock and is idempotent. */
export interface LocalBackend {
	layout: Layout;
	env: Record<string, string>;
	stop(): Promise<void>;
}

async function listDir(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch (err) {
		if (isErrno(err, "ENOENT")) return [];
		throw err;
	}
}

async function emptyDir(path: string): Promise<void> {
	await Promise.all(
		(await listDir(path)).map((f) =>
			rm(join(path, f), { recursive: true, force: true }),
		),
	);
}

async function removeGitLocks(dir: string): Promise<void> {
	await Promise.all(
		(await listDir(dir))
			.filter((f) => f.endsWith(".lock"))
			.map((f) => rm(join(dir, f), { force: true })),
	);
}

async function cleanCache(
	cacheDir: string,
	env: Record<string, string>,
): Promise<void> {
	const worktreesDir = join(cacheDir, "worktrees");
	const dirs = [cacheDir];
	for (const name of await listDir(worktreesDir)) {
		dirs.push(join(worktreesDir, name));
	}
	await Promise.all(dirs.map(removeGitLocks));
	await runGit(["worktree", "prune"], { gitDir: cacheDir, env });
}

async function resumeCleanup(
	layout: Layout,
	env: Record<string, string>,
): Promise<void> {
	await clearLockDir(layout.lockDir, { keep: ["watch"] });
	const caches = (await listDir(join(layout.root, "git"))).filter((f) =>
		f.endsWith(".git"),
	);
	for (const cache of caches) {
		await cleanCache(join(layout.root, "git", cache), env);
	}
	await emptyDir(join(layout.root, "jobs"));
	await emptyDir(layout.tmpDir);
}

/**
 * Starts the single-instance local watch backend: takes the `watch` lock
 * (throws "already running" for a second instance), cleans up after a crash,
 * writes the bot-owned gitconfig and marks the root as non-indexable.
 */
export async function startLocalBackend(opts: {
	root: string;
	home: string;
}): Promise<LocalBackend> {
	for (const [label, value] of [
		["root", opts.root],
		["home", opts.home],
	] as const) {
		if (!isAbsolute(value)) {
			throw new Error(`${label} must be an absolute path: ${value}`);
		}
	}
	const layout = layoutFor(opts.root);
	const env = buildEnv({
		home: opts.home,
		root: opts.root,
		extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
	});
	const lock = await tryLock(layout.lockDir, "watch");
	if (lock === null) {
		throw new Error(`local backend already running for ${opts.root}`);
	}
	try {
		await resumeCleanup(layout, env);
		const gitconfig = env.GIT_CONFIG_GLOBAL as string;
		await mkdir(dirname(gitconfig), { recursive: true });
		await writeFile(gitconfig, BOT_GITCONFIG);
		await writeFile(join(opts.root, ".metadata_never_index"), "");
	} catch (err) {
		await lock.release().catch(() => {});
		throw err;
	}
	let stopped = false;
	return {
		layout,
		env,
		async stop() {
			if (stopped) return;
			stopped = true;
			await lock.release();
		},
	};
}
