import { randomBytes } from "node:crypto";
import type { Dirent } from "node:fs";
import {
	lstat,
	mkdir,
	readdir,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";
import {
	basename,
	delimiter,
	dirname,
	isAbsolute,
	join,
	resolve,
	sep,
} from "node:path";
import { CREDENTIAL_HELPER_SOURCE } from "./credential-helper-script.js";
import { credentialSocketPath } from "./credential-server.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { clearLockDir, isErrno, releaseOrRetire, tryLock } from "./lock.js";
import { type Layout, layoutFor } from "./paths.js";

const BOT_GITCONFIG = [
	"[core]",
	"\thooksPath = /dev/null",
	"\tfsmonitor = false",
	"[credential]",
	"\thelper =",
	'[protocol "ext"]',
	"\tallow = never",
	"",
].join("\n");

/** How a PR is materialized for review in local watch mode. */
export type LocalReviewMode = "worktree" | "vercel" | "blob-only";

const gitConfigQuote = (value: string): string =>
	`"${value.replaceAll("\\", "\\\\").replaceAll('"', String.raw`\"`)}"`;

/** The bot gitconfig, with a github.com credential helper that asks the watcher over `socketPath` when given. Git calls a helper only after the host answers 401, so public repositories stay anonymous. */
export function botGitconfig(helper?: {
	execPath: string;
	scriptPath: string;
	socketPath: string;
}): string {
	if (!helper) return BOT_GITCONFIG;
	const command = `!${shellQuote(helper.execPath)} ${shellQuote(helper.scriptPath)} ${shellQuote(helper.socketPath)}`;
	return `${BOT_GITCONFIG}[credential "https://github.com"]\n\thelper = ${gitConfigQuote(command)}\n\tuseHttpPath = true\n`;
}

function shellQuote(value: string): string {
	return `'${value.replaceAll("'", String.raw`'\''`)}'`;
}

/**
 * macOS settings worth applying to the materialization root. `tmutil` changes
 * are a user action, so the backend only lists them.
 */
export function recommendedMacosSettings(root: string): string[] {
	return [
		`tmutil addexclusion ${shellQuote(root)}`,
		`keep ${root} out of iCloud Drive and other synced folders`,
	];
}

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
	/** Socket the watcher must serve git credentials on, or null when the backend was started without credentials. */
	credentialSocket: string | null;
	/**
	 * `env` plus a gitconfig that carries the github.com credential helper. Use it only for
	 * the bot's own git calls (clone, fetch, checkout, on-demand blob fetches). `env`, which
	 * installs and every other child inherit, never points at the helper. Equal to `env`
	 * when credentials were not requested.
	 */
	gitEnv: Record<string, string>;
	/** Secret the credential helper must present, held only in memory and in `gitEnv`; null when credentials were not requested. Pass it to `startCredentialServer`. */
	credentialNonce: string | null;
	stop(): Promise<void>;
}

async function listDir(path: string): Promise<string[]> {
	try {
		return await readdir(path);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		throw error;
	}
}

async function listEntries(path: string): Promise<Dirent[]> {
	try {
		return await readdir(path, { withFileTypes: true });
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		throw error;
	}
}

class Failures {
	readonly causes: Error[] = [];

	async attempt(what: string, fn: () => Promise<unknown>): Promise<void> {
		try {
			await fn();
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			this.causes.push(new Error(`${what}: ${reason}`, { cause: error }));
		}
	}

	throwIfAny(): void {
		if (this.causes.length === 0) return;
		throw new AggregateError(
			this.causes,
			`resume cleanup failed: ${this.causes.map((e) => e.message).join("; ")}`,
		);
	}
}

async function emptyDir(path: string, failures: Failures): Promise<void> {
	await failures.attempt(`unlink symlinked ${path}`, async () => {
		const stat = await lstat(path).catch((error) => {
			if (isErrno(error, "ENOENT")) return null;
			throw error;
		});
		if (stat?.isSymbolicLink()) await rm(path, { force: true });
	});
	await failures.attempt(`list ${path}`, async () => {
		await Promise.all(
			(await listDir(path)).map((f) =>
				failures.attempt(`remove ${join(path, f)}`, () =>
					rm(join(path, f), { recursive: true, force: true }),
				),
			),
		);
	});
}

async function removeGitLocks(
	dir: string,
	recursive: boolean,
	failures: Failures,
): Promise<void> {
	await failures.attempt(`clean git locks in ${dir}`, async () => {
		for (const entry of await listEntries(dir)) {
			const path = join(dir, entry.name);
			if (entry.isFile() && entry.name.endsWith(".lock")) {
				await failures.attempt(`remove ${path}`, () =>
					rm(path, { force: true }),
				);
			} else if (
				recursive &&
				entry.isDirectory() &&
				!entry.name.endsWith(".lock")
			) {
				await removeGitLocks(path, true, failures);
			}
		}
	});
}

async function cleanCache(
	cacheDir: string,
	env: Record<string, string>,
	failures: Failures,
): Promise<void> {
	const worktreesDir = join(cacheDir, "worktrees");
	await failures.attempt(`cache ${cacheDir}`, async () => {
		const linked = (await listEntries(worktreesDir))
			.filter((e) => e.isDirectory())
			.map((e) => join(worktreesDir, e.name));
		await removeGitLocks(cacheDir, false, failures);
		for (const d of linked) await removeGitLocks(d, false, failures);
		for (const sub of ["refs", "logs", "objects/info", "objects/pack"]) {
			await removeGitLocks(join(cacheDir, sub), true, failures);
		}
		await runGit(["worktree", "prune"], { gitDir: cacheDir, env });
	});
}

async function resumeCleanup(
	layout: Layout,
	env: Record<string, string>,
): Promise<void> {
	const failures = new Failures();
	await failures.attempt(`clear locks in ${layout.lockDir}`, () =>
		clearLockDir(layout.lockDir, { keep: ["watch"] }),
	);
	const gitDir = join(layout.root, "git");
	let caches: string[] = [];
	await failures.attempt(`list ${gitDir}`, async () => {
		caches = (await listDir(gitDir)).filter((f) => f.endsWith(".git"));
	});
	await Promise.all(
		caches.map((c) => cleanCache(join(gitDir, c), env, failures)),
	);
	await emptyDir(layout.jobsDir, failures);
	await emptyDir(layout.tmpDir, failures);
	await emptyDir(layout.runDir, failures);
	failures.throwIfAny();
}

const ROOT_MARKER = ".ai-review-bot-root";
const KNOWN_ROOT_ENTRIES: ReadonlySet<string> = new Set([
	"git",
	"wt",
	"meta",
	"locks",
	"jobs",
	"tmp",
	"run",
	"py-envs",
	"serena-home",
	"uv-cache",
	"pnpm-store",
	".metadata_never_index",
]);

function resolveAbsolute(label: string, value: string): string {
	if (!isAbsolute(value)) {
		throw new Error(`${label} must be an absolute path: ${value}`);
	}
	return resolve(value);
}

function contains(parent: string, child: string): boolean {
	const prefix = parent.endsWith(sep) ? parent : `${parent}${sep}`;
	return child === parent || child.startsWith(prefix);
}

async function canonicalize(path: string): Promise<string> {
	const rest: string[] = [];
	let current = path;
	for (;;) {
		try {
			return join(await realpath(current), ...rest.reverse());
		} catch (error) {
			if (!isErrno(error, "ENOENT") && !isErrno(error, "ENOTDIR")) throw error;
			const parent = dirname(current);
			if (parent === current) return path;
			rest.push(basename(current));
			current = parent;
		}
	}
}

function assertSafeRoot(root: string, home: string, realHome: string): void {
	const unsafe = (why: string) => new Error(`unsafe root ${root}: ${why}`);
	if (root === sep) throw unsafe("it is the filesystem root");
	if (root === home) throw unsafe("it equals the home argument");
	if (contains(root, home)) throw unsafe("it contains the home argument");
	if (contains(root, realHome)) {
		throw unsafe("it equals or contains the real home directory");
	}
}

async function writePrivateFile(path: string, content: string): Promise<void> {
	await mkdir(dirname(path), { recursive: true });
	const tmp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
	try {
		await writeFile(tmp, content, { mode: 0o600 });
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

async function hasBotEvidence(
	root: string,
	entries: string[],
): Promise<boolean> {
	if (entries.includes(".metadata_never_index")) return true;
	return (await listDir(join(root, "git"))).some((f) => f.endsWith(".git"));
}

async function claimRoot(root: string): Promise<void> {
	const entries = await listDir(root);
	if (entries.length > 0 && !entries.includes(ROOT_MARKER)) {
		const unknown = entries.filter((e) => !KNOWN_ROOT_ENTRIES.has(e));
		if (unknown.length > 0 || !(await hasBotEvidence(root, entries))) {
			const detail =
				unknown.length > 0
					? `contains unrecognized entries (${unknown.slice(0, 5).join(", ")})`
					: "shows no sign of being a bot root";
			throw new Error(
				`refusing to use root ${root}: it has no ${ROOT_MARKER} marker and ${detail}. If you really mean it, run: touch ${join(root, ROOT_MARKER)}`,
			);
		}
	}
	await mkdir(root, { recursive: true });
	await writeFile(join(root, ROOT_MARKER), "");
}

function absolutePath(): string {
	const entries = (process.env.PATH ?? "")
		.split(delimiter)
		.filter((entry) => entry !== "" && isAbsolute(entry));
	if (entries.length === 0) {
		throw new Error("PATH has no absolute entries, so git cannot be found");
	}
	return entries.join(delimiter);
}

/**
 * Starts the single-instance local watch backend: takes the `watch` lock
 * (throws "already running" for a second instance), cleans up after a crash,
 * writes the bot-owned gitconfig and marks the root as non-indexable.
 *
 * The gitconfig at `GIT_CONFIG_GLOBAL` is bot-owned and rewritten on every
 * start; nothing from the user's own git config applies. The root must be
 * local to one host and used by one watcher at a time: sharing it across hosts
 * or pid namespaces is unsupported. Leftover `wt-N` directories without
 * `.ready` are discarded by the next worktree lease.
 */
export async function startLocalBackend(opts: {
	root: string;
	home: string;
	/** Wire the github.com credential helper to a socket the caller will serve with `startCredentialServer`. */
	gitCredentials?: boolean;
}): Promise<LocalBackend> {
	const root = await canonicalize(resolveAbsolute("root", opts.root));
	const home = await canonicalize(resolveAbsolute("home", opts.home));
	assertSafeRoot(root, home, await canonicalize(resolve(homedir())));
	const layout = layoutFor(root);
	const env = buildEnv({ home, root, extra: { PATH: absolutePath() } });
	await claimRoot(root);
	const lock = await tryLock(layout.lockDir, "watch");
	if (lock === null) {
		throw new Error(`local backend already running for ${root}`);
	}
	let credentialSocket: string | null = null;
	let gitEnv = env;
	let credentialNonce: string | null = null;
	try {
		const gitconfig = env.GIT_CONFIG_GLOBAL;
		if (!gitconfig) throw new Error("buildEnv did not set GIT_CONFIG_GLOBAL");
		await writePrivateFile(gitconfig, botGitconfig());
		credentialSocket = opts.gitCredentials ? credentialSocketPath(root) : null;
		if (credentialSocket) {
			const scriptPath = join(dirname(gitconfig), "git-credential-helper.mjs");
			const credentialConfig = join(
				dirname(gitconfig),
				"gitconfig-credentials",
			);
			await writePrivateFile(scriptPath, CREDENTIAL_HELPER_SOURCE);
			await writePrivateFile(
				credentialConfig,
				botGitconfig({
					execPath: process.execPath,
					scriptPath,
					socketPath: credentialSocket,
				}),
			);
			credentialNonce = randomBytes(16).toString("hex");
			gitEnv = {
				...env,
				GIT_CONFIG_GLOBAL: credentialConfig,
				AI_REVIEW_GIT_NONCE: credentialNonce,
			};
		}
		await resumeCleanup(layout, env);
		await writeFile(join(root, ".metadata_never_index"), "");
	} catch (error) {
		try {
			await releaseOrRetire(lock);
		} catch (error_) {
			const reason = (e: unknown) =>
				e instanceof Error ? e.message : String(e);
			throw new AggregateError(
				[error, error_],
				`${reason(error)}; releasing the watch lock also failed: ${reason(error_)}; the lock file at ${join(layout.lockDir, "watch.lock")} will be taken over by the next start`,
			);
		}
		throw error;
	}
	let released = false;
	let releasing: Promise<void> | null = null;
	return {
		layout,
		env,
		credentialSocket,
		gitEnv,
		credentialNonce,
		async stop() {
			if (released) return;
			releasing ??= lock.release().then(
				() => {
					released = true;
				},
				(error) => {
					releasing = null;
					throw error;
				},
			);
			await releasing;
		},
	};
}
