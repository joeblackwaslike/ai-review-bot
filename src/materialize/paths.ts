import { join } from "node:path";

/** What a run id may contain. It is a path segment, so `.` and `..` are rejected separately. */
export const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;
const ENVKEY_RE = /^[0-9a-f]{16}$/;

function assertIndex(label: string, value: number): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error(`invalid ${label}: expected a positive integer`);
	}
}

/** Resolved on-disk locations for caches, worktrees, job dirs, temp and locks. */
export interface Layout {
	root: string;
	cacheDir(repoId: number): string;
	wtDir(repoId: number, n: number): string;
	wtReady(repoId: number, n: number): string;
	wtMeta(repoId: number, n: number): string;
	jobDir(runId: string): string;
	pyEnvsRoot(repoId: number): string;
	pyEnvDir(repoId: number, envkey: string): string;
	jobsDir: string;
	runDir: string;
	tmpDir: string;
	lockDir: string;
}

/** Builds the on-disk layout (spec section 3) under `root`. */
export function layoutFor(root: string): Layout {
	const layout: Layout = {
		root,
		cacheDir: (repoId) => join(root, "git", `${repoId}.git`),
		wtDir: (repoId, n) => {
			assertIndex("repoId", repoId);
			assertIndex("worktree index", n);
			return join(root, "wt", String(repoId), `wt-${n}`);
		},
		wtReady: (repoId, n) => `${layout.wtDir(repoId, n)}.ready`,
		wtMeta: (repoId, n) => {
			assertIndex("repoId", repoId);
			assertIndex("worktree index", n);
			return join(root, "meta", String(repoId), `wt-${n}.json`);
		},
		jobDir: (runId) => {
			if (!RUN_ID_RE.test(runId) || runId === "." || runId === "..") {
				throw new Error(`invalid run id ${JSON.stringify(runId)}`);
			}
			return join(layout.jobsDir, runId);
		},
		pyEnvsRoot: (repoId) => {
			assertIndex("repoId", repoId);
			return join(root, "py-envs", String(repoId));
		},
		pyEnvDir: (repoId, envkey) => {
			if (!ENVKEY_RE.test(envkey)) {
				throw new Error(`invalid envkey ${JSON.stringify(envkey)}`);
			}
			return join(layout.pyEnvsRoot(repoId), envkey);
		},
		jobsDir: join(root, "jobs"),
		runDir: join(root, "run"),
		tmpDir: join(root, "tmp"),
		lockDir: join(root, "locks"),
	};
	return layout;
}
