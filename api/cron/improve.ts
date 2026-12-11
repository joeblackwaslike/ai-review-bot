import type { VercelRequest, VercelResponse } from "@vercel/node";
import { getConfigTree } from "../../src/config/load.js";
import { getConfig } from "../../src/config.js";
import type { KvClient } from "../../src/feedback/kv.js";
import { createUpstashKv } from "../../src/feedback/kv.js";
import { improveRequest } from "../../src/improve/cron.js";
import { getDb } from "../../src/improve/db/client.js";
import type { IssueOctokit } from "../../src/improve/issues.js";
import { thresholdsFromEnv } from "../../src/improve/issues.js";
import { installationOctokit } from "../../src/improve/octokit.js";
import { runImproveCycle } from "../../src/improve/run.js";
import { resolveJudgeRole } from "../../src/roles.js";

function optionalKv(): KvClient | null {
	try {
		return createUpstashKv();
	} catch {
		// KV is only the reaction buffer; the corpus is the source of truth, so a
		// cycle without it still classifies and proposes from what is already
		// captured.
		return null;
	}
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
	const { status, body } = await improveRequest({
		authorization: req.headers.authorization,
		secret: process.env.CRON_SECRET,
		improveEnabled: getConfigTree().improve.enabled,
		run: async () => {
			const slug =
				process.env.IMPROVE_TARGET_REPO ?? "joeblackwaslike/ai-review-bot";
			const [owner, repo] = slug.split("/");
			if (owner === undefined || repo === undefined) {
				throw new Error(
					`IMPROVE_TARGET_REPO must be "owner/repo", got "${slug}"`,
				);
			}
			const config = getConfig();
			const octokit = (await installationOctokit(
				config.appId,
				config.privateKey,
				owner,
				repo,
			)) as unknown as IssueOctokit;

			return runImproveCycle({
				db: getDb(),
				kv: optionalKv(),
				octokit,
				owner,
				repo,
				selection: resolveJudgeRole(getConfigTree(), "classifier"),
				thresholds: thresholdsFromEnv(process.env),
			});
		},
	});
	console.log("improve cron request", { status, body });
	res.status(status).json(body);
}
