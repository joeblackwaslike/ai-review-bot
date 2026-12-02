import { isTrustedAuthorAssociation } from "../commands.js";
import type { PullFile } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";
import type { PolledPullRequest } from "../watch.js";
import type { CacheContext } from "./cache.js";
import type { LocalBackend } from "./local-backend.js";
import { openToolsForPr } from "./open-tools.js";

/**
 * Builds the `openTools` callback for `ai-review watch` from a running local backend.
 * Private repositories get no tools yet: the cache clones over anonymous HTTPS and the
 * job layer has no per-command git credential.
 */
export function watchToolOpener(
	backend: Pick<LocalBackend, "layout" | "env">,
	pullNumber: number,
): (pr: PolledPullRequest, files: PullFile[]) => Promise<ToolSession | null> {
	return async (pr, files) => {
		const repo = pr.base?.repo;
		if (!pr.base || !repo) {
			console.log("reviewer tools not opened", {
				pr: pullNumber,
				reason: "polled PR has no base repository",
			});
			return null;
		}
		if (repo.private !== false) {
			console.log("reviewer tools not opened", {
				pr: pullNumber,
				reason: "private repositories are not supported yet",
			});
			return null;
		}
		const ctx: CacheContext = {
			layout: backend.layout,
			env: backend.env,
			repoId: repo.id,
			url: repo.clone_url,
			defaultBranch: repo.default_branch,
		};
		return openToolsForPr(
			ctx,
			{
				number: pullNumber,
				headSha: pr.head.sha,
				baseSha: pr.base.sha,
				trusted: isTrustedAuthorAssociation(pr.author_association ?? "NONE"),
			},
			files,
		);
	};
}
