import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getConfigTree } from "../../src/config/load.js";
import { pollFeedbackRequest } from "../../src/feedback/cron.js";
import { createUpstashKv } from "../../src/feedback/kv.js";
import type { OctokitLike } from "../../src/feedback/reactions.js";
import { getReviewerGitHubApp } from "../../src/github-app.js";
import { getDb } from "../../src/improve/db/client.js";
import { drainKvEvents } from "../../src/improve/drain.js";
import type { ReviewerId } from "../../src/reviewer-id.js";
import { logReviewerReadiness } from "../../src/reviewers.js";

/** Stops starting comments 30 s in; a comment started at the edge can take up to 10 s more (8 s request, 2 s stamp), leaving about 20 s of the 60 s limit for pruning and the corpus drain. */
const POLL_BUDGET_MS = 30_000;

export default async function handler(req: VercelRequest, res: VercelResponse) {
	logReviewerReadiness();
	const { status, body } = await pollFeedbackRequest({
		authorization: req.headers.authorization,
		secret: process.env.CRON_SECRET,
		feedbackEnabled: getConfigTree().review.feedbackEnabled,
		budgetMs: POLL_BUDGET_MS,
		buildDeps: () => ({
			kv: createUpstashKv(),
			getOctokit: async (
				reviewer: ReviewerId,
				installationId: number,
			): Promise<OctokitLike> => {
				const app = getReviewerGitHubApp(reviewer);
				return (await app.getInstallationOctokit(
					installationId,
				)) as unknown as OctokitLike;
			},
			nowMs: Date.now(),
		}),
	});
	console.log("feedback poll request", { status, body });

	// Drain the KV buffer into the corpus after the poll, so reactions observed
	// on this pass land in the same run. LLM-free and idempotent, so it stays
	// well inside the 60s budget and a failure costs nothing — the buffer is not
	// consumed, and the next run picks up whatever this one missed.
	if (status === 200 && getConfigTree().improve.enabled) {
		try {
			const drained = await drainKvEvents({
				kv: createUpstashKv(),
				db: getDb(),
			});
			console.log("improve: drained KV events", drained);
		} catch (error) {
			console.error("improve: drain failed", {
				error:
					error instanceof Error
						? `${error.name}: ${error.message}`
						: String(error),
			});
		}
	}

	res.status(status).json(body);
}
