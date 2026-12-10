import { checkE2eEnv, parseTarget } from "../src/sandbox/e2e-guard.js";
import { runMarker } from "../src/sandbox/posting.js";

const guard = checkE2eEnv(process.env);
if (!guard.ok) {
	console.error(
		`sandbox:e2e did not run. It posts a real review through a real Vercel Sandbox, so it needs an explicit opt-in and every input:\n${guard.problems.map((p) => `  - ${p}`).join("\n")}`,
	);
	process.exit(2);
}

const target = parseTarget(process.env.SANDBOX_E2E_PR ?? "");
const sender = process.env.SANDBOX_E2E_SENDER;
if (!target || !sender) throw new Error("unreachable: the guard checked both");

const { jobBundle } = await import("../src/sandbox/job-bundle.js");

if (!jobBundle("/", process.env)) {
	console.error(
		`sandbox:e2e did not run: no job bundle found (JOB_BUNDLE_PATH=${process.env.JOB_BUNDLE_PATH ?? "unset"}, none in dist/; run pnpm bundle:job), so the run would fall back and post a diff-only review`,
	);
	process.exit(2);
}

const { REVIEWER_TUNING } = await import("../src/reviewer-tuning.js");
const { getReviewerGitHubApp, runScheduledReview } = await import(
	"../src/github-app.js"
);
const { getLiveReviewerAppConfig } = await import("../src/reviewers.js");
const { newRunId } = await import("../src/sandbox/run-id.js");

REVIEWER_TUNING.toolLoop = true;

const reviewer = process.env.SANDBOX_E2E_REVIEWER ?? "claude";
const config = await getLiveReviewerAppConfig(reviewer);
const app = getReviewerGitHubApp(reviewer);
const { owner, repo, pullNumber } = target;

const { data: installation } = await app.octokit.request(
	"GET /repos/{owner}/{repo}/installation",
	{ owner, repo },
);
const installationId = installation.id;
const octokit = await app.getInstallationOctokit(installationId);
const { data: pull } = await octokit.request(
	"GET /repos/{owner}/{repo}/pulls/{pull_number}",
	{ owner, repo, pull_number: pullNumber },
);
const headSha = pull.head.sha;

const runId = newRunId();
const startedAt = Date.now();
console.log("sandbox:e2e starting", {
	owner,
	repo,
	pullNumber,
	headSha,
	runId,
});
const result = await runScheduledReview(
	{
		reviewer,
		owner,
		repo,
		pullNumber,
		headSha,
		action: "e2e",
		installationId,
		runId,
		sender: { login: sender, type: "User" },
	},
	app,
	config,
	startedAt,
);
const elapsedSeconds = Math.round((Date.now() - startedAt) / 1000);

const reviews = await octokit.paginate(
	"GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
	{ owner, repo, pull_number: pullNumber },
);
const posted = reviews.find((review) =>
	review.body?.includes(runMarker(runId)),
);
if (!posted) {
	console.error(
		"sandbox:e2e found no review carrying this run's marker. The run fell back to diff-only or has not resolved yet, so a diff-only review may now be on the PR",
		{ result, runId, elapsedSeconds },
	);
	process.exit(1);
}
const cost = /<!-- ai-review:cost=([^ ]+) -->/.exec(posted.body ?? "")?.[1];
console.log("sandbox:e2e posted a sandbox review", {
	result,
	review: posted.html_url,
	cost: cost ?? "unavailable",
	elapsedSeconds,
});
