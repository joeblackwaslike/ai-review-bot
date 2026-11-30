import { join } from "node:path";

const RUN_ID_RE = /^[A-Za-z0-9._-]+$/;

/** Resolved on-disk locations for caches, worktrees, job dirs, temp and locks. */
export interface Layout {
	root: string;
	cacheDir(repoId: number): string;
	wtDir(repoId: number, n: number): string;
	jobDir(runId: string): string;
	tmpDir: string;
	lockDir: string;
}

/** Builds the on-disk layout (spec section 3) under `root`. */
export function layoutFor(root: string): Layout {
	return {
		root,
		cacheDir: (repoId) => join(root, "git", `${repoId}.git`),
		wtDir: (repoId, n) => join(root, "wt", String(repoId), `wt-${n}`),
		jobDir: (runId) => {
			if (!RUN_ID_RE.test(runId) || runId === "." || runId === "..") {
				throw new Error(`invalid run id ${JSON.stringify(runId)}`);
			}
			return join(root, "jobs", runId);
		},
		tmpDir: join(root, "tmp"),
		lockDir: join(root, "locks"),
	};
}
