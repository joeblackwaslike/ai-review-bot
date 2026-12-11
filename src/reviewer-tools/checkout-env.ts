import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { PullFile } from "../review.js";
import { isolatedEnv } from "./git-env.js";
import { createGitRunner } from "./git-runner.js";
import { gitShowReader } from "./git-show-reader.js";
import type { ToolEnv } from "./tool-set.js";
import type { SymbolBackend } from "./types.js";

const git = promisify(execFile);

const BASE_WORKTREE_TIMEOUT_MS = 60_000;

/** A checkout of the PR head at `path`, with the SHAs of both sides of the diff. The base-side worktree is built under `scratchDir` when given, else the OS temp directory. `gitEnv` replaces the minimal isolated git environment when the clone is blobless and must fetch missing blobs, for example with credentials. */
export interface Checkout {
	path: string;
	baseSha: string;
	headSha: string;
	scratchDir?: string;
	gitEnv?: NodeJS.ProcessEnv;
}

/** Tools plus the cleanup that releases what they hold; call `dispose` once the review ends. */
export interface ToolSession {
	env: ToolEnv;
	dispose: () => Promise<void>;
}

const lexicalOnly: SymbolBackend = {
	available: () => "unavailable",
	symbols: async () => [],
	find: async () => [],
	references: async () => [],
};

const renames = (files: PullFile[]): Map<string, string> =>
	new Map(
		files.flatMap((f): [string, string][] =>
			f.previous_filename ? [[f.filename, f.previous_filename]] : [],
		),
	);

async function addBaseWorktree(checkout: Checkout): Promise<string> {
	const parent = checkout.scratchDir ?? tmpdir();
	await mkdir(parent, { recursive: true });
	const dir = await mkdtemp(join(parent, "ai-review-base-"));
	try {
		await git("git", ["worktree", "add", "--detach", dir, checkout.baseSha], {
			cwd: checkout.path,
			env: checkout.gitEnv ?? isolatedEnv(),
			timeout: BASE_WORKTREE_TIMEOUT_MS,
			killSignal: "SIGKILL",
		});
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
	return dir;
}

/**
 * Reviewer tools over a checkout of the PR head. The base side is a second worktree built
 * on first use and removed by the returned `dispose`. Symbols are lexical only: no language
 * server is started.
 */
export function toolEnvForCheckout(
	checkout: Checkout,
	files: PullFile[],
	signal?: AbortSignal,
	extras: Pick<ToolEnv, "github" | "pr"> = {},
): ToolSession {
	const renamed = renames(files);
	let base: Promise<string> | undefined;
	const env: ToolEnv = {
		blobs: gitShowReader(checkout.path, checkout, checkout.gitEnv),
		symbols: lexicalOnly,
		git: createGitRunner({
			cwd: checkout.path,
			baseSha: checkout.baseSha,
			headSha: checkout.headSha,
			env: checkout.gitEnv ?? isolatedEnv(),
		}),
		changedPaths: new Set(
			files.flatMap((f) =>
				f.previous_filename ? [f.filename, f.previous_filename] : [f.filename],
			),
		),
		onToolError: (info) => {
			console.log("tool_error", info);
		},
		...extras,
		...(signal ? { signal } : {}),
		ws: {
			headRoot: checkout.path,
			baseRoot: () => {
				base ??= addBaseWorktree(checkout).catch((error) => {
					base = undefined;
					throw error;
				});
				return base;
			},
			renamedFrom: (path) => renamed.get(path),
			excluded: (path) => /(^|\/)\.git(\/|$)/.test(path),
			skippedPaths: [],
			trusted: false,
		},
	};
	const dispose = async () => {
		if (!base) return;
		const dir = await base.catch(() => undefined);
		if (!dir) return;
		await git("git", ["worktree", "remove", "--force", dir], {
			cwd: checkout.path,
			env: isolatedEnv(),
		}).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	};
	return { env, dispose };
}
