import { isTrustedAuthorAssociation } from "../commands.js";
import type { PullFile } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";
import {
	type OctokitLike,
	octokitGithubPort,
} from "../reviewer-tools/github-port.js";
import type { PolledPullRequest } from "../watch.js";
import type { CacheContext } from "./cache.js";
import type { LocalBackend } from "./local-backend.js";
import { openToolsForPr } from "./open-tools.js";

/** Opens tools for a polled PR; `drain` resolves once every opening still in flight has finished and cleaned up after itself, or after `timeoutMs` (default 30s) so a slow clone cannot stall exit. */
export type WatchToolOpener = ((
	pr: PolledPullRequest,
	files: PullFile[],
	signal?: AbortSignal,
) => Promise<ToolSession | null>) & {
	drain(timeoutMs?: number): Promise<void>;
};

const DRAIN_TIMEOUT_MS = 30_000;

function notOpened(pullNumber: number, reason: string): null {
	console.log("reviewer tools not opened", { pr: pullNumber, reason });
	return null;
}

/**
 * Builds the `openTools` callback for `ai-review watch` from a running local backend.
 * Private repositories get tools only when `credentials` says the watcher serves git
 * credentials for this repository; without them the clone would fail. An opening whose caller stopped waiting
 * (`signal` aborted) disposes its own session, and `drain` lets the caller wait for that
 * before releasing the backend. With `github`, each session also gets the GitHub port and the
 * pull request text, which switches on `ci_results` and `linked_work_item`.
 */
export function watchToolOpener(
	backend: Pick<LocalBackend, "layout" | "gitEnv">,
	pullNumber: number,
	options: {
		credentials?: boolean;
		github?: { octokit: OctokitLike; owner: string; repo: string };
	} = {},
): WatchToolOpener {
	const inFlight = new Set<Promise<unknown>>();
	const open: WatchToolOpener = Object.assign(
		async (
			pr: PolledPullRequest,
			files: PullFile[],
			signal?: AbortSignal,
		): Promise<ToolSession | null> => {
			const repo = pr.base?.repo;
			if (!pr.base || !repo) {
				return notOpened(pullNumber, "polled PR has no base repository");
			}
			if (repo.private !== false && !options.credentials) {
				return notOpened(
					pullNumber,
					"private repository and no git credentials are available",
				);
			}
			const ctx: CacheContext = {
				layout: backend.layout,
				env: backend.gitEnv,
				repoId: repo.id,
				url: repo.clone_url,
				defaultBranch: repo.default_branch,
			};
			const opening = openToolsForPr(
				ctx,
				{
					number: pullNumber,
					headSha: pr.head.sha,
					baseSha: pr.base.sha,
					trusted: isTrustedAuthorAssociation(pr.author_association ?? "NONE"),
				},
				files,
				signal,
			).then(async (session) => {
				if (session && signal?.aborted) {
					await session.dispose();
					return null;
				}
				if (session && options.github) {
					const { octokit, owner, repo: name } = options.github;
					Object.assign(session.env, {
						github: octokitGithubPort(octokit, {
							owner,
							repo: name,
							prNumber: pullNumber,
						}),
						pr: {
							title: pr.title,
							body: pr.body ?? "",
							branch: pr.head.ref ?? "",
							headSha: pr.head.sha,
						},
					});
				}
				return session;
			});
			inFlight.add(opening);
			const forget = () => inFlight.delete(opening);
			opening.then(forget, forget);
			return opening;
		},
		{
			drain: async (timeoutMs = DRAIN_TIMEOUT_MS) => {
				if (inFlight.size === 0) return;
				let timer: NodeJS.Timeout | undefined;
				const timedOut = new Promise<"timeout">((resolve) => {
					timer = setTimeout(() => resolve("timeout"), timeoutMs);
				});
				const result = await Promise.race([
					Promise.allSettled([...inFlight]),
					timedOut,
				]);
				clearTimeout(timer);
				if (result === "timeout") {
					console.warn("reviewer tool openings still running at exit", {
						count: inFlight.size,
						timeoutMs,
					});
				}
			},
		},
	);
	return open;
}
