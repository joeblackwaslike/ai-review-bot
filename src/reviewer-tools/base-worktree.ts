import { randomUUID } from "node:crypto";
import {
	access,
	mkdir,
	readFile,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname } from "node:path";

const DEFAULT_WAIT_MS = 20_000;

/** Inputs for {@link createBaseWorktree}. */
export interface BaseWorktreeOptions {
	build: () => Promise<string>;
	markerPath: string;
	waitMs?: number;
	onBuildError?: (error: unknown) => void;
}

/** Handle to one job's lazily built base worktree. */
export interface BaseWorktree {
	get(): Promise<string | "warming_up">;
}

async function readLiveMarker(markerPath: string): Promise<string | null> {
	try {
		const root = await readFile(markerPath, "utf8");
		await access(root);
		return root;
	} catch {
		return null;
	}
}

/**
 * Builds the base worktree at most once at a time and exposes its root only
 * after the marker file holding the root path has been written.
 *
 * `get()` resolves to the root, or to `"warming_up"` when `waitMs` (default
 * 20s) elapses first; the timeout abandons the wait, never the build. When
 * `build` fails, `get()` rejects with that error and the next `get()` starts a
 * fresh build. A failure no `get()` was still waiting on is passed to
 * `onBuildError`. A marker from an earlier process is honored only while the
 * root it names still exists.
 *
 * Contract for callers: `build` must be idempotent per path, because a failed
 * build or a failed marker write makes the next `get()` build again. Both
 * `markerPath` and the build root must be unique per job and keyed to the head
 * and base SHAs, since the marker holds only a path.
 */
export function createBaseWorktree(opts: BaseWorktreeOptions): BaseWorktree {
	const waitMs = opts.waitMs ?? DEFAULT_WAIT_MS;
	let inflight: Promise<string> | null = null;
	let waiters = 0;

	const start = async (): Promise<string> => {
		const existing = await readLiveMarker(opts.markerPath);
		if (existing !== null) return existing;
		const root = await opts.build();
		await mkdir(dirname(opts.markerPath), { recursive: true });
		const tmp = `${opts.markerPath}.${randomUUID()}.tmp`;
		try {
			await writeFile(tmp, root);
			await rename(tmp, opts.markerPath);
		} catch (error) {
			await rm(tmp, { force: true });
			throw error;
		}
		return root;
	};

	const reportBuildError = (err: unknown): void => {
		try {
			opts.onBuildError?.(err);
		} catch {
			return;
		}
	};

	return {
		async get() {
			if (inflight === null) {
				const attempt = start();
				inflight = attempt;
				attempt.catch((error: unknown) => {
					if (inflight === attempt) inflight = null;
					if (waiters === 0) reportBuildError(error);
				});
			}
			waiters++;
			let timer: NodeJS.Timeout | undefined;
			const timeout = new Promise<"warming_up">((resolve) => {
				timer = setTimeout(() => {
					resolve("warming_up");
				}, waitMs);
			});
			try {
				return await Promise.race([inflight, timeout]);
			} finally {
				clearTimeout(timer);
				waiters--;
			}
		},
	};
}
