#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";
import { inspect } from "node:util";
import { App, Octokit } from "octokit";
import { enableAgentLogFile } from "./agent-log.js";
import {
	auditRepo,
	type ReviewScope,
	runLocalAudit,
	runLocalReview,
} from "./audit.js";
import { makeReady, type OctokitLike } from "./audit-pr.js";
import { resolveAnthropicAuth, resolveSubscriptionAuth } from "./auth.js";
import {
	CLI_CREDENTIAL_VARS,
	type CliCredentialVar,
	KEYCHAIN_SERVICE,
	listCredentialSources,
	looksLikeCompletePemOneLiner,
	resolveCliCredentials,
	setCredential,
	unsetCredential,
} from "./cli-creds.js";
import { getConfigTree } from "./config/load.js";
import { getConfig, getOpenAIAppConfig } from "./config.js";
import { gateRepoSlug, gateRoot, runGate } from "./gate/run.js";
import {
	type BackfillOctokit,
	type BackfillResult,
	backfillPr,
	discoverReviewedPrs,
	findingsMissingReactions,
	findUnratedFindings,
	type ReviewCommentPayload,
} from "./improve/backfill.js";
import { classifyBundles } from "./improve/classify.js";
import { getDb } from "./improve/db/client.js";
import {
	insertClassified,
	listFindingOutcomes,
	listLiveCatalog,
	listUnclassifiedBundles,
} from "./improve/db/repo.js";
import {
	openProposalIssue,
	planProposals,
	thresholdsFromEnv,
} from "./improve/issues.js";
import { fpSignature } from "./improve/match.js";
import { installationApp, installationOctokit } from "./improve/octokit.js";
import {
	formatSkillOutcomes,
	inReportingWindow,
	ledgerKey,
	loadLedgers,
	parseSinceDate,
	summarizeSkillOutcomes,
} from "./improve/skill-outcomes.js";
import {
	computeSeverityReliability,
	computeSkillSignals,
	detectDuplicateClusters,
} from "./improve/trends.js";
import {
	buildLedger,
	fetchLedgerEvidence,
	type RequestLike,
} from "./ledger/github.js";
import {
	type CredentialServer,
	startCredentialServer,
} from "./materialize/credential-server.js";
import {
	type LocalBackend,
	startLocalBackend,
} from "./materialize/local-backend.js";
import { mintRepoToken } from "./materialize/watch-credentials.js";
import { watchToolOpener } from "./materialize/watch-tools.js";
import { ingest } from "./mistakes/ingest.js";
import { mistakesRoot, openMistakeLog } from "./mistakes/log.js";
import { branchForHead, headShaFor } from "./mistakes/session.js";
import { computeCost } from "./models.js";
import { defaultPricingFile, primePrices } from "./pricing.js";
import { defaultFixturesDir, runReplay } from "./replay/command.js";
import { runVerifierSpike } from "./replay/verifier-spike/command.js";
import { modelCall } from "./replay/verifier-spike/model.js";
import { formatCost, slugify } from "./report.js";
import { type LegacyProvider, reviewerFromLegacy } from "./reviewer-id.js";
import type { OctokitLike as GithubOctokitLike } from "./reviewer-tools/github-port.js";
import { REVIEWER_TUNING } from "./reviewer-tuning.js";
import {
	getReviewerAppConfig,
	listReviewerIds,
	reviewerReadiness,
} from "./reviewers.js";
import { defaultGitRunner } from "./sources.js";
import { type ReviewerTarget, subscriptionAuthFor, watchPr } from "./watch.js";

function fatal(msg: string): never {
	console.error(`Error: ${msg}`);
	process.exit(1);
}

// Reads the value for a value-taking flag at args[i]. Errors clearly if the
// value is missing (flag was last) or looks like another flag (e.g.
// `--commit --slug x` would otherwise silently swallow `--slug` as the sha).
// Pass `i++` so the consumed value is skipped by the loop.
function requireValue(args: string[], i: number, flag: string): string {
	const value = args[i + 1];
	if (value === undefined || value.startsWith("--")) {
		fatal(`Flag ${flag} requires a value`);
	}
	return value;
}

function usage(): never {
	console.error("Usage:");
	console.error(
		"  ai-review review [--full | --commit <sha>] [--slug <slug>] [--title <t>] [--out <dir>] [--extra <text>] [--json]",
	);
	console.error(
		"      Local code review → Markdown report in docs/code-reviews/.",
	);
	console.error(
		"      Auth: prefers OPENAI_API_KEY / ANTHROPIC_API_KEY, else falls back to your",
	);
	console.error(
		"      logged-in `codex` / `claude` subscription (local, personal use only).",
	);
	console.error(
		"  ai-review audit [--full] [--dry-run] [--out <dir>] [--extra <text>] [--json]",
	);
	console.error("  ai-review ready [pr#]");
	console.error(
		"  ai-review mistakes ingest [--repo <owner/name>] [--root <dir>]",
	);
	console.error(
		"      Resolve gate runs to Claude Code sessions and record no-mistakes decisions.",
	);
	console.error("  ai-review gate [--base <ref>] [--extra <text>]");
	console.error(
		"      Review the branch against its base for the no-mistakes pipeline. Writes",
	);
	console.error(
		"      findings to NO_MISTAKES_FINDINGS_FILE when set, else prints them and",
	);
	console.error("      exits 1 on an error finding.");
	console.error(
		"  ai-review watch --pr <n> [--repo <owner/name>] [--provider anthropic|openai] [--interval <seconds>] [--no-circuit-breaker]",
	);
	console.error(
		"      Poll an open PR and re-review on every push using local subscription",
	);
	console.error(
		"      auth, posting as the same GitHub App bot identities production uses.",
	);
	console.error(
		"      Personal, local use only — exits when the PR merges or closes.",
	);
	console.error("  ai-review creds set <VAR> [value]");
	console.error("  ai-review creds list");
	console.error("  ai-review creds unset <VAR>");
	console.error(
		`      Store/inspect/remove CLI credentials in the macOS Keychain (service`,
	);
	console.error(
		`      "${KEYCHAIN_SERVICE}") so watch/review/audit work outside this repo —`,
	);
	console.error(
		"      see docs/cli-and-npm.md for which vars are needed and where to find them.",
	);
	console.error("  ai-review replay [--fixtures <dir>]");
	console.error(
		"  ai-review replay --record <pr-url> --provider anthropic|openai --bot <login> [--fixtures <dir>]",
	);
	console.error(
		"      Offline replay of recorded review rounds (exit 1 on guard failure or no",
	);
	console.error(
		"      fixtures); --record writes a fixture + proposed labels to src/replay/fixtures/.",
	);
	console.error(
		"  ai-review replay --live [--reviewer <id>] [--as <reviewer>] [--rounds <n>] [--max-cost <usd>]  (opt-in, spends tokens, never gates CI)",
	);
	console.error(
		"  ai-review replay --experiment plan|run|score [--plan-file <path>] [--fixtures <dir>]  (pre-registered plan; run spends tokens, exits 3 when partial); score also takes --final (once per plan)",
	);
	console.error("  ai-review backfill --repo <owner/name> [--pr <n>] [--json]");
	console.error("  ai-review unrated --repo <owner/name> --pr <n> [--json]");
	console.error(
		"      Harvest already-posted findings, reactions and reply threads into the",
	);
	console.error(
		"      Neon corpus. Requires DATABASE_URL. Idempotent — safe to re-run.",
	);
	console.error("  ai-review classify [--limit <n>] [--dry-run] [--json]");
	console.error(
		"      Classify captured feedback into intents. Requires DATABASE_URL.",
	);
	console.error("  ai-review trends [--json]");
	console.error(
		"  ai-review verifier-spike [--tier cheap|mid] [--max-cost <usd>] [--plan] [--json] [--fixtures <dir>] [--cache <dir>]",
	);
	console.error(
		"      Cross-vendor refute-to-drop verifier over the labelled fixtures (S3 spike). Needs GITHUB_TOKEN and both provider logins; --plan makes no calls.",
	);
	console.error(
		"  ai-review skill-outcomes [--since <YYYY-MM-DD>] [--repo <owner/name>] [--json]",
	);
	console.error(
		"      Per-skill fixed/rejected/deferred/restated counts for findings posted since a date (default 2026-11-02, after B2).",
	);
	console.error(
		"      Reads skills from the corpus (DATABASE_URL) and each outcome from the live PR ledger (GITHUB_TOKEN).",
	);
	console.error("  ai-review propose [--repo <owner/name>] [--dry-run]");
	console.error(
		"      File a GitHub issue for each quality signal above threshold.",
	);
	console.error(
		"      Report severity reliability, repeated claims and per-skill signal.",
	);
	console.error(
		"  ai-review OWNER/REPO [...]      (legacy remote audit — deprecated)",
	);
	process.exit(1);
}

function createApp(): App {
	const appId = process.env.GITHUB_APP_ID;
	const rawKey = process.env.GITHUB_APP_PRIVATE_KEY;
	if (!appId) fatal("GITHUB_APP_ID environment variable is required");
	if (!rawKey) fatal("GITHUB_APP_PRIVATE_KEY environment variable is required");
	return new App({
		appId,
		// Normalize escaped newlines stored as \n in env vars.
		privateKey: rawKey.replaceAll(String.raw`\n`, "\n"),
	});
}

function originSlug(): { owner: string; repo: string } {
	let url: string;
	try {
		url = execFileSync("git", ["remote", "get-url", "origin"], {
			encoding: "utf-8",
			timeout: 5000,
		}).trim();
	} catch {
		fatal("not inside a git repository with an 'origin' remote");
	}
	const m = /github\.com[:/]([^/]+)\/(.+?)(?:\.git)?$/.exec(url);
	if (!m) fatal(`Cannot parse owner/repo from origin: ${url}`);
	const [, owner, repo] = m;
	if (owner === undefined || repo === undefined) {
		fatal(`Cannot parse owner/repo from origin: ${url}`);
	}
	return { owner, repo };
}

function splitSlug(slug: string): { owner: string; repo: string } {
	const [owner, repo] = slug.split("/");
	if (owner === undefined || repo === undefined) {
		fatal(`Expected <owner>/<name>, got: ${slug}`);
	}
	return { owner, repo };
}

async function buildResolvePr() {
	const { owner, repo } = originSlug();
	const claude = getConfig({ requireWebhookSecret: false });
	const codex = getOpenAIAppConfig({ requireWebhookSecret: false });
	const claudeKit = await installationOctokit(
		claude.appId,
		claude.privateKey,
		owner,
		repo,
	);
	const codexKit = await installationOctokit(
		codex.appId,
		codex.privateKey,
		owner,
		repo,
	);
	const { data: repoData } = await claudeKit.request(
		"GET /repos/{owner}/{repo}",
		{
			owner,
			repo,
		},
	);

	// Each postProviderReview must run under the matching identity; runLocalAudit
	// uses ctx.octokit for branch/PR ops and looks up per-provider kits via postAs.
	return {
		octokit: claudeKit as unknown as OctokitLike,
		owner,
		repo,
		baseBranch: repoData.default_branch,
		postAs: [
			{
				provider: "anthropic" as const,
				prefix: claude.reviewCommentPrefix,
				octokit: claudeKit as unknown as OctokitLike,
			},
			{
				provider: "openai" as const,
				prefix: codex.reviewCommentPrefix,
				octokit: codexKit as unknown as OctokitLike,
			},
		],
	};
}

function gitOut(args: string[]): string | null {
	try {
		return execFileSync("git", args, {
			encoding: "utf-8",
			timeout: 5000,
		}).trim();
	} catch {
		return null;
	}
}

function deriveSlug(scope: ReviewScope): string {
	if (scope.kind === "commit") {
		const subject = gitOut(["show", "-s", "--format=%s", scope.sha]);
		return slugify(subject ?? scope.sha.slice(0, 7));
	}
	if (scope.kind === "full") return "full-audit";
	const branch = gitOut(["rev-parse", "--abbrev-ref", "HEAD"]);
	return slugify(branch && branch !== "HEAD" ? branch : "local-changes");
}

function deriveTitle(scope: ReviewScope): string {
	if (scope.kind === "commit")
		return `Code Review — commit ${scope.sha.slice(0, 7)}`;
	if (scope.kind === "full") return "Code Review — full tree";
	return "Code Review — local changes";
}

async function cmdReview(args: string[]): Promise<void> {
	let scope: ReviewScope = { kind: "changed" };
	let slug: string | undefined;
	let title: string | undefined;
	let extra = "";
	let outDir = "docs/code-reviews";
	let json = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--full") scope = { kind: "full" };
		else if (a === "--commit")
			scope = { kind: "commit", sha: requireValue(args, i++, a) };
		else if (a === "--slug") slug = requireValue(args, i++, a);
		else if (a === "--title") title = requireValue(args, i++, a);
		else if (a === "--extra") extra = requireValue(args, i++, a);
		else if (a === "--out") outDir = requireValue(args, i++, a);
		else if (a === "--json") json = true;
		else if (a?.startsWith("--")) fatal(`Unknown flag: ${a}`);
	}

	const { owner, repo } = originSlug();
	const mistakes = openMistakeLog({
		owner,
		repo,
		source: "review",
		branch: branchForHead(defaultGitRunner(process.cwd())),
	});
	const result = await runLocalReview({
		mistakes,
		headSha: headShaFor(scope, gitOut(["rev-parse", "HEAD"])),
		cwd: process.cwd(),
		scope,
		docsDir: outDir,
		slug: slug ?? deriveSlug(scope),
		title: title ?? deriveTitle(scope),
		owner,
		repo,
		remote: `https://github.com/${owner}/${repo}`,
		extraInstructions: extra,
	});

	if (json) {
		console.log(
			JSON.stringify({
				path: result.path,
				durationSeconds: result.durationSeconds,
				costUsd: result.costUsd,
				filesReviewed: result.filesReviewed,
				providers: result.providersRun,
			}),
		);
	} else {
		console.log(`Report: ${result.path}`);
		console.log(
			`${result.filesReviewed} file(s) · ${result.providersRun.join(" + ")} · ${result.durationSeconds}s · ${formatCost(result.costUsd)}`,
		);
	}
}

export async function cmdAudit(args: string[]): Promise<void> {
	let mode: "changed" | "full" = "changed";
	let dryRun = false;
	let outDir = ".ai-review";
	let extra = "";
	let json = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--full") mode = "full";
		else if (a === "--dry-run") dryRun = true;
		else if (a === "--out") outDir = requireValue(args, i++, a);
		else if (a === "--extra") extra = requireValue(args, i++, a);
		else if (a === "--json") json = true;
		else if (a?.startsWith("--")) fatal(`Unknown flag: ${a}`);
	}

	// Validate both apps' creds upfront so a non-dry-run doesn't burn two
	// expensive provider passes only to fail at PR-post time.
	if (!dryRun) {
		try {
			getConfig({ requireWebhookSecret: false });
			getOpenAIAppConfig({ requireWebhookSecret: false });
		} catch (error) {
			// String(err) collapses a plain-object throw to "[object Object]"
			// (and throws outright for a null-prototype one) — inspect() keeps
			// whatever detail the thrown value actually carries. Strings pass
			// through unchanged rather than getting quote-wrapped by inspect().
			fatal(
				error instanceof Error
					? error.message
					: typeof error === "string"
						? error
						: inspect(error, { customInspect: false }),
			);
		}
	}

	const result = await runLocalAudit({
		cwd: process.cwd(),
		mode,
		outDir,
		dryRun,
		extraInstructions: extra,
		...(dryRun ? {} : { resolvePr: buildResolvePr }),
	});

	if (json) {
		console.log(
			JSON.stringify({
				pr: result.pr,
				url: result.url,
				artifacts: result.artifacts,
			}),
		);
	} else {
		console.log(`Artifacts: ${result.artifacts.join(", ")}`);
		if (result.url) console.log(`Review PR: ${result.url}`);
	}
}

async function cmdReady(args: string[]): Promise<void> {
	const positional = args.find((a) => !a.startsWith("--"));
	const { owner, repo } = originSlug();
	const claude = getConfig({ requireWebhookSecret: false });
	const octokit = await installationOctokit(
		claude.appId,
		claude.privateKey,
		owner,
		repo,
	);

	// `ready` always acts under the Claude identity; the PR number is
	// provider-agnostic, so reading the anthropic artifact is sufficient.
	let pr = positional ? Number(positional) : undefined;
	if (!pr) {
		try {
			const meta = JSON.parse(
				await readFile(".ai-review/audit-anthropic.json", "utf-8"),
			);
			pr = meta?.meta?.pr;
		} catch (error) {
			if (error instanceof SyntaxError)
				fatal(
					"audit file .ai-review/audit-anthropic.json is corrupt: could not parse JSON",
				);
			// File absent (ENOENT) → fall through to the "no PR" fatal below.
			// Any other error (e.g. EACCES) is unexpected — rethrow.
			if ((error as { code?: string }).code !== "ENOENT") throw error;
		}
	}
	if (!pr)
		fatal(
			"No PR number given and none recorded in .ai-review/audit-anthropic.json",
		);

	const { data: repoData } = await octokit.request(
		"GET /repos/{owner}/{repo}",
		{
			owner,
			repo,
		},
	);
	await makeReady({
		octokit: octokit as unknown as OctokitLike,
		owner,
		repo,
		pullNumber: pr,
		base: repoData.default_branch,
	});
	console.log(
		`PR #${pr} retargeted to ${repoData.default_branch} and marked ready.`,
	);
}

async function startToolBackend(): Promise<LocalBackend | null> {
	if (!REVIEWER_TUNING.toolLoop) return null;
	try {
		return await startLocalBackend({
			root: join(homedir(), ".ai-review", "materialize"),
			home: join(homedir(), ".ai-review", "materialize-home"),
			gitCredentials: true,
		});
	} catch (error) {
		console.error(
			"reviewer tools unavailable for this watch; reviewing from the diff",
			error,
		);
		return null;
	}
}

const MINT_STARTUP_TIMEOUT_MS = 8000;

async function startWatchCredentials(
	backend: LocalBackend | null,
	target: ReviewerTarget,
	owner: string,
	repo: string,
): Promise<CredentialServer | null> {
	if (!backend?.credentialSocket || !backend.credentialNonce) return null;
	const mintToken = (signal: AbortSignal) =>
		mintRepoToken(target.app, target.installationId, repo, signal);
	try {
		const initialToken = await mintToken(
			AbortSignal.timeout(MINT_STARTUP_TIMEOUT_MS),
		);
		const server = await startCredentialServer({
			socketPath: backend.credentialSocket,
			owner,
			repo,
			nonce: backend.credentialNonce,
			mintToken,
			initialToken,
		});
		console.log(
			`git credentials for ${owner}/${repo} come from the ${target.reviewer} installation`,
		);
		return server;
	} catch (error) {
		console.error(
			"git credentials unavailable for this watch; private repositories will be reviewed from the diff",
			{
				repo: `${owner}/${repo}`,
				installationId: target.installationId,
				reason: error instanceof Error ? error.message : String(error),
			},
		);
		return null;
	}
}

export async function cmdWatch(args: string[]): Promise<void> {
	let pr: number | undefined;
	let repoArg: string | undefined;
	const reviewerArgs: string[] = [];
	// 5-min conservative default; see CLAUDE.md §watch and
	// docs/post-mortem-review-loop-churn.md. --interval overrides for a
	// supervised fast pass.
	let intervalSeconds = 300;
	let noCircuitBreaker = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--pr") {
			const raw = requireValue(args, i++, a);
			pr = Number(raw);
			if (!Number.isInteger(pr) || pr <= 0) {
				fatal(`--pr must be a positive integer, got: ${raw}`);
			}
		} else if (a === "--repo") repoArg = requireValue(args, i++, a);
		else if (a === "--reviewer") reviewerArgs.push(requireValue(args, i++, a));
		else if (a === "--provider") {
			const v = requireValue(args, i++, a);
			if (v !== "anthropic" && v !== "openai") {
				fatal(`--provider must be anthropic or openai, got: ${v}`);
			}
			reviewerArgs.push(reviewerFromLegacy(v));
		} else if (a === "--interval") {
			const raw = requireValue(args, i++, a);
			intervalSeconds = Number(raw);
			if (!Number.isInteger(intervalSeconds) || intervalSeconds <= 0) {
				fatal(`--interval must be a positive integer, got: ${raw}`);
			}
		} else if (a === "--no-circuit-breaker") noCircuitBreaker = true;
		else if (a?.startsWith("--")) fatal(`Unknown flag: ${a}`);
	}
	if (pr === undefined) fatal("--pr <n> is required");

	if (repoArg && !/^[^/\s]+\/[^/\s]+$/.test(repoArg)) {
		fatal(`--repo must be <owner>/<name>, got: ${repoArg}`);
	}
	const { owner, repo } = repoArg ? splitSlug(repoArg) : originSlug();

	const tree = getConfigTree();
	const known = listReviewerIds();
	for (const id of reviewerArgs) {
		if (!known.includes(id)) fatal(`Unknown reviewer: ${id}`);
		const { ready, missing } = reviewerReadiness(id, "cli");
		if (!ready) {
			fatal(
				`reviewer ${id} is not ready for the CLI: missing ${missing.join(", ")}`,
			);
		}
	}
	const reviewers = reviewerArgs.length
		? [...new Set(reviewerArgs)]
		: known.filter((id) => reviewerReadiness(id, "cli").ready);
	if (reviewers.length === 0) {
		fatal("no enabled reviewer is ready for the CLI");
	}

	const targets: ReviewerTarget[] = [];
	for (const reviewer of reviewers) {
		const config = getReviewerAppConfig(reviewer, {
			requireWebhookSecret: false,
		});
		const { app, installationId } = await installationApp(
			config.appId,
			config.privateKey,
			owner,
			repo,
		);
		targets.push({ reviewer, app, installationId, config });
	}

	const [primary] = targets;
	if (primary === undefined) {
		throw new Error("watch needs at least one reviewer target");
	}
	const pollOctokit = await primary.app.getInstallationOctokit(
		primary.installationId,
	);

	console.log(
		`Watching ${owner}/${repo}#${pr} (${reviewers.join(", ")}) every ${intervalSeconds}s — Ctrl-C to stop early.`,
	);

	const backend = await startToolBackend();
	let credentials: CredentialServer | null = null;
	let stopping = false;
	const stopOnSignal = (signal: NodeJS.Signals) => {
		if (stopping) return;
		stopping = true;
		void Promise.resolve()
			.then(() => credentials?.close())
			.catch((error) => {
				console.error("credential server close failed", error);
			})
			.then(() => backend?.stop())
			.catch((error) => {
				console.error("backend stop failed", error);
			})
			.finally(() => process.exit(signal === "SIGINT" ? 130 : 143));
	};
	if (backend) {
		process.once("SIGINT", stopOnSignal);
		process.once("SIGTERM", stopOnSignal);
	}
	credentials = await startWatchCredentials(backend, primary, owner, repo);
	const opener = backend
		? watchToolOpener(backend, pr, {
				credentials: credentials !== null,
				github: {
					octokit: pollOctokit as unknown as GithubOctokitLike,
					owner,
					repo,
				},
			})
		: null;
	let result: Awaited<ReturnType<typeof watchPr>>;
	try {
		result = await watchPr({
			owner,
			repo,
			pullNumber: pr,
			pollOctokit: pollOctokit as unknown as OctokitLike,
			targets,
			resolveAuthFor: subscriptionAuthFor(tree, resolveSubscriptionAuth),
			intervalMs: intervalSeconds * 1000,
			...(opener ? { openTools: opener } : {}),
			...(noCircuitBreaker ? { circuitBreaker: false as const } : {}),
		});
	} finally {
		process.off("SIGINT", stopOnSignal);
		process.off("SIGTERM", stopOnSignal);
		await opener?.drain().catch((error) => {
			console.error("tool opener drain failed", error);
		});
		await credentials?.close().catch((error) => {
			console.error("credential server close failed", error);
		});
		await backend?.stop().catch((error) => {
			console.error("backend stop failed", error);
		});
	}

	console.log(`Stopped: ${result.reason} after ${result.cycles} cycle(s).`);
}

async function cmdLegacyRemote(args: string[]): Promise<void> {
	const repoArg = args[0];
	if (repoArg === undefined || !repoArg.includes("/")) usage();
	const slashIdx = repoArg.indexOf("/");
	const owner = repoArg.slice(0, slashIdx);
	const repo = repoArg.slice(slashIdx + 1);

	let ref: string | undefined;
	let dryRun = false;
	let extraInstructions = "";
	let provider: LegacyProvider = "anthropic";

	for (let i = 1; i < args.length; i++) {
		const a = args[i];
		if (a === "--ref") {
			ref = requireValue(args, i++, a);
		} else if (a === "--dry-run") {
			dryRun = true;
		} else if (a === "--extra") {
			extraInstructions = requireValue(args, i++, a);
		} else if (a === "--provider") {
			const val = requireValue(args, i++, a);
			if (val !== "anthropic" && val !== "openai")
				fatal(`Invalid provider: ${val} (must be "anthropic" or "openai")`);
			provider = val;
		} else if (a?.startsWith("--")) {
			fatal(`Unknown flag: ${a}`);
		}
	}

	if (!owner || !repo) usage();

	const app = createApp();
	await auditRepo({
		app,
		owner,
		repo,
		ref,
		extraInstructions,
		dryRun,
		provider,
	});
}

/** Merge gate for the review loop: our findings that were answered in a reply
 * but never rated with a reaction.
 *
 * Exits non-zero when any exist, so "I answered every thread" cannot be mistaken
 * for "I fed the reviewer every verdict". On ai-review-bot#47 the two came apart
 * for four rounds — twelve findings argued with in replies, none of them rated,
 * and nothing anywhere reported it. */
async function cmdUnrated(args: string[]): Promise<void> {
	let slug: string | undefined;
	let pr: number | undefined;
	let json = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--repo") slug = args[++i];
		else if (a === "--pr") {
			const raw = args[++i];
			pr = Number(raw);
			if (!Number.isInteger(pr) || pr <= 0) {
				fatal(`--pr must be a positive integer, got: ${raw}`);
			}
		} else if (a === "--json") json = true;
		else if (a?.startsWith("--")) fatal(`Unknown flag: ${a}`);
	}

	const [owner, repo] = (slug ?? "").split("/");
	if (!owner || !repo) fatal("--repo <owner/name> is required");
	if (!pr) fatal("--pr <n> is required");

	const token = process.env.GITHUB_TOKEN;
	const octokit = (token
		? new Octokit({ auth: token })
		: await (async () => {
				const config = getConfig({ requireWebhookSecret: false });
				return installationOctokit(
					config.appId,
					config.privateKey,
					owner,
					repo,
				);
			})()) as unknown as BackfillOctokit;

	const comments = (await octokit.paginate(
		"GET /repos/{owner}/{repo}/pulls/{pull_number}/comments",
		{ owner, repo, pull_number: pr, per_page: 100 },
	)) as ReviewCommentPayload[];

	// `reactions` is what the whole check turns on, and `?? 0` would read a
	// missing key as "nobody rated it" — every finding would look unrated and the
	// gate would be confidently wrong with nothing in the output to say why.
	const missingReactions = findingsMissingReactions(comments).length;
	if (missingReactions > 0) {
		fatal(
			`${missingReactions} finding(s) came back without a \`reactions\` field — ` +
				"the API response shape is not what this check assumes, so its result " +
				"would be meaningless. Refusing to report a verdict.",
		);
	}

	const unrated = findUnratedFindings(comments);
	if (json) {
		console.log(
			JSON.stringify(
				unrated.map((c) => ({
					id: c.id,
					url: `https://github.com/${owner}/${repo}/pull/${pr}#discussion_r${c.id}`,
					path: c.path,
					line: c.line,
				})),
				null,
				2,
			),
		);
	} else if (unrated.length === 0) {
		console.log(`#${pr}: every answered finding is rated`);
	} else {
		console.log(
			`#${pr}: ${unrated.length} answered finding(s) with no reaction — rate each before merging`,
		);
		for (const c of unrated) {
			console.log(
				`  https://github.com/${owner}/${repo}/pull/${pr}#discussion_r${c.id}  ${c.path}:${c.line}`,
			);
		}
	}
	if (unrated.length > 0) process.exitCode = 1;
}

async function cmdBackfill(args: string[]): Promise<void> {
	let slug: string | undefined;
	let pr: number | undefined;
	let json = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--repo") slug = requireValue(args, i++, a);
		else if (a === "--pr") {
			const raw = requireValue(args, i++, a);
			pr = Number(raw);
			// Without this, `--pr 55x` yields NaN, which is falsy and silently
			// falls through to repo-wide discovery — a typo would harvest every
			// reviewed PR instead of failing.
			if (!Number.isInteger(pr) || pr <= 0) {
				fatal(`--pr must be a positive integer, got: ${raw}`);
			}
		} else if (a === "--json") json = true;
		else if (a?.startsWith("--")) fatal(`Unknown flag: ${a}`);
	}

	const [owner, repo] = (slug ?? "").split("/");
	if (!owner || !repo) fatal("--repo <owner/name> is required");

	// The backfill only reads (comments, reactions, threads) and posts nothing,
	// so a personal token is sufficient and is preferred when present: it avoids
	// needing the App's private key on a developer machine just to harvest.
	const token = process.env.GITHUB_TOKEN;
	const octokit = (token
		? new Octokit({ auth: token })
		: await (async () => {
				const config = getConfig({ requireWebhookSecret: false });
				return installationOctokit(
					config.appId,
					config.privateKey,
					owner,
					repo,
				);
			})()) as unknown as BackfillOctokit;

	const targets = pr ? [pr] : await discoverReviewedPrs(octokit, owner, repo);
	if (!pr) {
		console.error(`Discovered ${targets.length} reviewed PR(s) in ${slug}`);
	}

	const db = getDb();
	const results: BackfillResult[] = [];
	for (const number of targets) {
		const result = await backfillPr(
			{ db, octokit },
			{ owner, repo, pr: number },
		);
		results.push(result);
		if (!json) {
			console.log(
				`#${number}: ${result.findings} findings, ${result.reactions} reactions, ${result.replies} replies, ${result.prComments} pr_comments` +
					(result.unparseable > 0 ? `, ${result.unparseable} unparseable` : ""),
			);
		}
	}

	const totals = results.reduce(
		(acc, r) => ({
			findings: acc.findings + r.findings,
			reactions: acc.reactions + r.reactions,
			replies: acc.replies + r.replies,
			unparseable: acc.unparseable + r.unparseable,
			prComments: acc.prComments + r.prComments,
		}),
		{ findings: 0, reactions: 0, replies: 0, unparseable: 0, prComments: 0 },
	);

	if (json) console.log(JSON.stringify({ prs: results, totals }, null, 2));
	else console.log(`\nTotals: ${JSON.stringify(totals)}`);
}

async function cmdClassify(args: string[]): Promise<void> {
	let limit = 500;
	let json = false;
	let dryRun = false;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--limit") {
			const raw = requireValue(args, i++, a);
			limit = Number(raw);
			if (!Number.isInteger(limit) || limit <= 0) {
				fatal(`--limit must be a positive integer, got: ${raw}`);
			}
		} else if (a === "--dry-run") dryRun = true;
		else if (a === "--json") json = true;
		else if (a?.startsWith("--")) fatal(`Unknown flag: ${a}`);
	}

	const db = getDb();
	const bundles = await listUnclassifiedBundles(db, limit);
	if (bundles.length === 0) {
		// Must respect --json like every other exit path; a caller parsing stdout
		// should never get prose because the queue happened to be empty.
		console.log(
			json
				? JSON.stringify(
						{ considered: 0, classified: 0, written: 0, byIntent: {} },
						null,
						2,
					)
				: "Nothing to classify.",
		);
		return;
	}

	// Same auth posture as `ai-review review`: an explicit OAuth token or the
	// logged-in `claude` subscription first, else the API key. Local CLI
	// only — never reachable from a webhook path (see src/auth.ts).
	const auth = await resolveAnthropicAuth().catch((error: unknown) => {
		// Falling back to ambient credentials is intended, but a network or
		// keychain failure should not look like "no subscription configured".
		console.error("classify: auth resolution failed; using ambient config", {
			error:
				error instanceof Error
					? `${error.name}: ${error.message}`
					: String(error),
		});
		return undefined;
	});
	const run = await classifyBundles(
		bundles,
		{ provider: "anthropic", model: "claude-haiku-5-5", effort: "low" },
		auth,
	);
	const classified = run.classified;

	const byId = new Map(bundles.map((b) => [b.rawFeedbackId, b]));
	let written = 0;
	let orphaned = 0;
	for (const c of classified) {
		const bundle = byId.get(c.rawFeedbackId);
		// Unreachable unless the query and the classifier disagree about which
		// rows are in play. Counted and reported rather than dropped in silence,
		// since a classification with nowhere to go means one of the two is wrong.
		if (!bundle) {
			orphaned++;
			continue;
		}
		if (dryRun) continue;
		written += await insertClassified(db, {
			rawFeedbackId: c.rawFeedbackId,
			intent: c.intent,
			confidence: c.confidence.toFixed(2),
			isBotRelated: c.isBotRelated,
			matchedFindingId: bundle.findingId,
			fpSignature: fpSignature(bundle.skills, bundle.findingTitle),
			model: c.model,
		});
	}

	const counts: Record<string, number> = {};
	for (const c of classified) counts[c.intent] = (counts[c.intent] ?? 0) + 1;
	const deterministic = classified.filter(
		(c) => c.model === "deterministic",
	).length;

	const summary = {
		considered: bundles.length,
		classified: classified.length,
		unresolved: bundles.length - classified.length,
		orphaned,
		failedBatches: run.failedBatches,
		truncatedReplies: run.truncated,
		deterministic,
		viaModel: classified.length - deterministic,
		written,
		byIntent: counts,
	};
	console.log(
		json ? JSON.stringify(summary, null, 2) : JSON.stringify(summary),
	);
}

async function cmdSkillOutcomes(args: string[]): Promise<void> {
	let json = false;
	let since = "2026-11-02";
	let repoFilter: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--json") json = true;
		else if (a === "--since") since = requireValue(args, i++, a);
		else if (a === "--repo") repoFilter = requireValue(args, i++, a);
		else fatal(`Unexpected argument: ${a}`);
	}
	const sinceDate = parseSinceDate(since);
	if (!sinceDate) fatal("--since must be a real date in YYYY-MM-DD form");
	const token = process.env.GITHUB_TOKEN;
	if (!token) fatal("GITHUB_TOKEN is required to read each PR's ledger");
	const octokit = new Octokit({ auth: token });

	const all = (
		await listLiveCatalog(getDb()).catch((error: unknown) => {
			fatal(
				`could not read the corpus (is DATABASE_URL set?): ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		})
	).filter((f) => !repoFilter || `${f.owner}/${f.repo}` === repoFilter);
	const reported = all.filter((f) => inReportingWindow(f, sinceDate));

	const tree = getConfigTree();
	const { ledgers, failed } = await loadLedgers(
		reported,
		async (f, prefix) =>
			buildLedger(
				await fetchLedgerEvidence(octokit as unknown as RequestLike, {
					owner: f.owner,
					repo: f.repo,
					pull: f.pr,
					commentPrefix: prefix,
					reviewer: f.reviewer,
					appSlug: tree.reviewers[f.reviewer]?.appSlug,
				}),
			),
		(reviewer) => tree.reviewers[reviewer]?.commentPrefix,
	);
	for (const [key, message] of failed)
		console.error(`ledger unavailable for ${key}: ${message}`);

	const rows = summarizeSkillOutcomes(all, (f) => ledgers.get(ledgerKey(f)), {
		since: sinceDate,
	});
	if (json) {
		console.log(
			JSON.stringify(
				{
					since,
					findings: reported.length,
					prs: new Set(reported.map((f) => `${f.owner}/${f.repo}#${f.pr}`))
						.size,
					ledgersFailed: [...failed.keys()],
					rows,
				},
				null,
				2,
			),
		);
		return;
	}
	console.log(`Findings posted since ${since}: ${reported.length}\n`);
	console.log(formatSkillOutcomes(rows));
	if (failed.size > 0)
		console.log(
			`\n${failed.size} ledger(s) unavailable; those findings count as unmatched.`,
		);
}

async function cmdTrends(args: string[]): Promise<void> {
	let json = false;
	for (const a of args) {
		if (a === "--json") json = true;
		// Rejected rather than ignored: `ai-review trends myrepo` silently
		// producing a full unfiltered report looks like it honoured the argument.
		else fatal(`Unexpected argument: ${a}`);
	}

	const outcomes = await listFindingOutcomes(getDb()).catch(
		(error: unknown) => {
			fatal(
				`could not read the corpus (is DATABASE_URL set?): ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		},
	);
	const severity = computeSeverityReliability(outcomes);
	const duplicates = detectDuplicateClusters(outcomes);
	const skills = computeSkillSignals(outcomes);

	if (json) {
		console.log(JSON.stringify({ severity, duplicates, skills }, null, 2));
		return;
	}

	console.log(`Findings with feedback: ${outcomes.length}\n`);
	console.log("Severity reliability (least reliable first):");
	for (const s of severity) {
		console.log(
			`  ${s.severity.padEnd(7)} useful=${s.useful} low_value=${s.lowValue} wrong=${s.wrong}  (${Math.round(s.usefulRatio * 100)}% useful, n=${s.sampleSize})`,
		);
	}

	console.log(`\nRepeated claims (${duplicates.length} cluster(s)):`);
	for (const d of duplicates) {
		console.log(
			`  x${d.findingIds.length}  #${d.pr} ${d.path} — \`${d.identifier}\``,
		);
		for (const t of d.titles) console.log(`        ${t.slice(0, 76)}`);
	}

	console.log(
		`\nPer-skill signal (${skills.length} skill(s) above min sample):`,
	);
	if (skills.length === 0) {
		console.log(
			"  none yet — backfilled findings carry no skills, so this fills in as live captures accumulate",
		);
	}
	for (const s of skills) {
		console.log(
			`  ${s.skill.padEnd(28)} negative=${Math.round(s.negativeRatio * 100)}% (n=${s.sampleSize})`,
		);
	}
}

async function cmdPropose(args: string[]): Promise<void> {
	let dryRun = false;
	let slug = process.env.IMPROVE_TARGET_REPO ?? "joeblackwaslike/ai-review-bot";
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--dry-run") dryRun = true;
		else if (a === "--repo") slug = requireValue(args, i++, a);
		else fatal(`Unexpected argument: ${a}`);
	}
	const [owner, repo] = slug.split("/");
	if (!owner || !repo) fatal("--repo must be <owner>/<name>");

	const outcomes = await listFindingOutcomes(getDb()).catch(
		(error: unknown) => {
			fatal(
				`could not read the corpus (is DATABASE_URL set?): ${
					error instanceof Error ? error.message : String(error)
				}`,
			);
		},
	);

	// One parser for both the CLI and the cron: raw Number() yields NaN on a
	// typo'd threshold, and a NaN comparison is always false — detection would
	// silently switch off with nothing to say why.
	const plans = planProposals(outcomes, thresholdsFromEnv(process.env));

	if (plans.length === 0) {
		console.log("No signal above threshold — nothing to propose.");
		return;
	}

	const token = process.env.GITHUB_TOKEN;
	// Two separate getConfig() calls here previously each re-parsed and
	// re-validated the full env — and, worse, calling it unconditionally would
	// require GITHUB_APP_ID/PRIVATE_KEY even for the GITHUB_TOKEN-only path
	// below, which doesn't need them. Keep it inside the branch that actually
	// needs it, but call it only once there.
	let octokit: Octokit;
	if (token) {
		octokit = new Octokit({ auth: token });
	} else {
		const claudeConfig = getConfig({ requireWebhookSecret: false });
		octokit = await installationOctokit(
			claudeConfig.appId,
			claudeConfig.privateKey,
			owner,
			repo,
		);
	}

	let failed = 0;
	for (const plan of plans) {
		const result = await openProposalIssue({
			octokit,
			owner,
			repo,
			plan,
			dryRun,
		});
		if (result.action === "failed") failed++;
		console.log(
			`${plan.kind}: ${result.action}${result.url ? ` — ${result.url}` : ""}`,
		);
		if (dryRun) console.log(`  ${plan.title}`);
	}

	// A run where every proposal failed to reach GitHub must not look like a
	// successful run to a cron or a shell caller.
	if (failed > 0 && failed === plans.length) {
		fatal(`all ${failed} proposal(s) failed to reach GitHub`);
	}
}

// A value typed as the third positional arg to `creds set` sits in *our own*
// argv and typically lands in shell history. When the value is omitted, read
// it through a channel that avoids both: piped stdin (the realistic flow —
// `op read ... | ai-review creds set VAR`) or, for an interactive terminal, a
// hidden prompt (raw mode, not `readline`'s default echo-on behavior — a
// visible interactive prompt still exposes the value on-screen/in
// scrollback while typing). The positional form still works for scripted
// callers that have already accepted that trade-off; the docs lead with the
// safer form.
//
// Neither form avoids the Keychain write's own residual exposure: it shells
// out to `security add-generic-password ... -w <value>`, which briefly
// holds the value in *that subprocess's* argv regardless of how this CLI
// obtained it. `security`'s only non-argv input mode is an interactive
// double-entry terminal prompt, incompatible with the piped/non-interactive
// flow above — see `docs/cli-and-npm.md`'s "Residual exposure" note and
// `defaultWriteKeychain` in cli-creds.ts, which mirrors `src/auth.ts`'s
// existing OAuth-token Keychain writer for the same reason.
export interface CmdCredsIO {
	readSecret?: () => Promise<string>;
}

// Reads one line from the controlling terminal without echoing it (Ctrl-C
// aborts, backspace edits). Registers `end`/`error` listeners alongside
// `data` so the promise always settles even if stdin closes or errors
// before a newline arrives (e.g. Ctrl-D on an empty prompt, a broken pipe,
// or a CI pseudo-TTY) -- without them this could hang the process forever
// with stdin stuck in raw mode and no way to interrupt it.
export function readHiddenLine(promptText: string): Promise<string> {
	return new Promise((resolve, reject) => {
		const stdin = process.stdin;
		process.stdout.write(promptText);
		// `setRawMode?.()` on its own silently no-ops when unavailable — a TTY
		// without raw-mode support (some CI pseudo-TTYs, certain terminal
		// emulation layers) would then fall through to cooked mode, where the
		// terminal itself echoes every typed character to the screen and
		// scrollback despite the "input hidden" prompt. Fail closed instead of
		// silently downgrading a security-relevant guarantee.
		if (!stdin.setRawMode) {
			process.stdout.write("\n");
			reject(
				new Error(
					"Interactive hidden input is not available on this terminal. Pipe the value on stdin instead.",
				),
			);
			return;
		}
		const wasRaw = stdin.isRaw ?? false;
		try {
			stdin.setRawMode(true);
		} catch (error) {
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}
		try {
			stdin.resume();
			stdin.setEncoding("utf-8");
		} catch (error) {
			// Neither call is expected to throw in practice, but if one did, the
			// event listeners below aren't attached yet — `cleanup()` (which
			// removes them) can't run this early, so restore raw mode directly
			// here instead of leaving the terminal stuck in raw mode.
			stdin.setRawMode?.(wasRaw);
			stdin.pause();
			reject(error instanceof Error ? error : new Error(String(error)));
			return;
		}

		let value = "";
		let settled = false;
		const cleanup = () => {
			stdin.removeListener("data", onData);
			stdin.removeListener("end", onEnd);
			stdin.removeListener("error", onError);
			stdin.setRawMode?.(wasRaw);
			stdin.pause();
		};
		const settleResolve = (result: string) => {
			if (settled) return;
			settled = true;
			cleanup();
			resolve(result);
		};
		const settleReject = (err: Error) => {
			if (settled) return;
			settled = true;
			cleanup();
			reject(err);
		};
		const onData = (chunk: string) => {
			for (const char of chunk) {
				if (char === "\r" || char === "\n") {
					process.stdout.write("\n");
					settleResolve(value);
					return;
				}
				if (char === "\u0003") {
					// Ctrl-C
					process.stdout.write("\n");
					settleReject(new Error("Aborted."));
					return;
				}
				if (char === "\u0004") {
					// Ctrl-D / EOF. Raw mode disables the terminal's own canonical
					// EOF handling, so this arrives as a literal data byte rather
					// than a stream `end` event -- without this branch it would
					// silently become part of the typed value instead of ending
					// input, and the interactive prompt would have no way to
					// submit an empty/EOF value at all.
					process.stdout.write("\n");
					settleResolve(value);
					return;
				}
				if (char === "\u007f" || char === "\b") {
					value = value.slice(0, -1);
					continue;
				}
				value += char;
			}
		};
		const onEnd = () => {
			process.stdout.write("\n");
			settleResolve(value);
		};
		const onError = (err: Error) => {
			settleReject(err);
		};
		stdin.on("data", onData);
		stdin.once("end", onEnd);
		stdin.once("error", onError);
	});
}

// Consumes `process.stdin` to EOF in the non-TTY branch — call at most once
// per process invocation. Fine for `creds set`'s single-read use, but a
// second read anywhere else in the same process would see an already-closed
// stream.
async function defaultReadSecret(): Promise<string> {
	if (!process.stdin.isTTY) {
		const chunks: Buffer[] = [];
		for await (const chunk of process.stdin) {
			chunks.push(chunk as Buffer);
		}
		return Buffer.concat(chunks).toString("utf-8").trim();
	}
	// Trimmed for the same reason the non-TTY branch above trims: a stray
	// trailing `\r` (Windows-style paste) or leading/trailing space typed
	// into the hidden prompt shouldn't be stored as part of the credential.
	return (await readHiddenLine("Value (input hidden): ")).trim();
}

// `looksLikeCompletePemOneLiner` now lives in cli-creds.ts, imported above —
// setCredential() there needs the same shape check as a defense-in-depth
// backstop for callers that bypass this CLI layer (see the comment on
// setCredential itself), so a single definition is shared by both call
// sites instead of drifting as two copies.

// Intentionally duplicated with cli-creds.ts's assertKnownCredentialVar, not
// a guard left behind by accident: this one is the CLI-layer fail-fast path
// (fatal() + a clean usage message before anything touches the Keychain),
// the other is the library-layer defense-in-depth backstop for a caller that
// imports setCredential/unsetCredential directly and bypasses this file
// entirely. Removing either changes a real behavioral guarantee — see the
// cmdCreds/setCredential tests, which each assert their own layer's guard
// fires independently.
// Both call sites already guard `!varName` (and `fatal()` there) before
// calling this, so `name` is never actually undefined here — typed as
// `string`, not `string | undefined`, so that stays true at the type level
// instead of by convention.
function ensureKnownCredentialVar(name: string): CliCredentialVar {
	if (!CLI_CREDENTIAL_VARS.some((v) => v === name)) {
		fatal(
			`Unknown credential variable "${name}". Supported: ${CLI_CREDENTIAL_VARS.join(", ")}`,
		);
	}
	return name as CliCredentialVar;
}

export async function cmdCreds(
	args: string[],
	io: CmdCredsIO = {},
): Promise<void> {
	const [action, varName, value, ...extra] = args;
	if (action === "set") {
		if (!varName) fatal("Usage: ai-review creds set <VAR> [value]");
		// Extra positional args are most often an unquoted value with spaces
		// (`ai-review creds set VAR one two` instead of `"one two"`) — silently
		// dropping everything past the second arg would store `one` and lose
		// the rest with no error, the same truncated-value failure mode the
		// PEM shape check below exists to catch for a different cause.
		if (extra.length > 0) {
			fatal(
				"Usage: ai-review creds set <VAR> [value] — unexpected extra arguments; did you forget to quote the value?",
			);
		}
		const knownVar = ensureKnownCredentialVar(varName);
		if (value !== undefined && knownVar.endsWith("_PRIVATE_KEY")) {
			process.stderr.write(
				"ai-review: tip — omit the value and pipe it on stdin instead; a positional value is visible via `ps` and typically lands in shell history.\n",
			);
		}
		const resolvedValue =
			value ?? (await (io.readSecret ?? defaultReadSecret)());
		if (!resolvedValue) fatal("No value provided.");
		if (
			knownVar.endsWith("_PRIVATE_KEY") &&
			!looksLikeCompletePemOneLiner(resolvedValue)
		) {
			fatal(
				`${knownVar} doesn't look like a complete PEM (expected the single-line \\n-escaped form — see docs/cli-and-npm.md). A raw multi-line paste into an interactive prompt truncates after the first line; use the documented pipe form instead, e.g.: ... | ai-review creds set ${knownVar}`,
			);
		}
		await setCredential(knownVar, resolvedValue);
		console.log(
			`Set ${knownVar} in the Keychain (service: ${KEYCHAIN_SERVICE}).`,
		);
		return;
	}
	if (action === "list") {
		const sources = await listCredentialSources();
		for (const v of CLI_CREDENTIAL_VARS) {
			if (sources[v] === "keychain") console.log(`✓ ${v} (Keychain)`);
			else if (sources[v] === "xdg") {
				// `creds unset` only removes from the Keychain — flag this
				// distinctly so it's never mistaken for something `unset` can
				// clear. See docs/cli-and-npm.md's XDG fallback section.
				console.log(
					`✓ ${v} (~/.config/ai-review/.env — creds unset won't remove this; edit the file directly)`,
				);
			} else console.log(`✗ ${v}`);
		}
		return;
	}
	if (action === "unset") {
		if (!varName) fatal("Usage: ai-review creds unset <VAR>");
		if (value !== undefined || extra.length > 0) {
			fatal("Usage: ai-review creds unset <VAR> — takes no value.");
		}
		const knownVar = ensureKnownCredentialVar(varName);
		await unsetCredential(knownVar);
		// `unsetCredential` only ever touches the Keychain — it has no path to
		// edit ~/.config/ai-review/.env. A var satisfied purely by that file
		// is untouched by this call and will keep resolving from it, so a flat
		// "Removed" message would be a lie for exactly the vars where the XDG
		// fallback actually matters. Check the post-delete source and say so.
		const sources = await listCredentialSources();
		if (sources[knownVar] === "xdg") {
			console.log(
				`Removed ${knownVar} from the Keychain (if it was set), but it is still set in ~/.config/ai-review/.env — creds unset does not edit that file. Remove it there manually to fully clear it.`,
			);
		} else {
			console.log(`Removed ${knownVar} from the Keychain (if it was set).`);
		}
		return;
	}
	fatal("Usage: ai-review creds set <VAR> [value] | list | unset <VAR>");
}

async function cmdGate(args: string[]): Promise<void> {
	let base: string | undefined;
	let extra: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const a = args[i];
		if (a === "--base") base = requireValue(args, i++, a);
		else if (a === "--extra") extra = requireValue(args, i++, a);
		else fatal(`Unknown argument: ${a}`);
	}
	const root = gateRoot(process.cwd());
	const { owner, repo } = gateRepoSlug(
		gitOut(["remote", "get-url", "origin"]),
		root,
	);
	const runGit = defaultGitRunner(root);
	const result = await runGate({
		cwd: root,
		owner,
		repo,
		base,
		extra,
		runGit,
		mistakes: openMistakeLog({
			owner,
			repo,
			source: "gate",
			branch: branchForHead(runGit),
		}),
		findingsFile: process.env.NO_MISTAKES_FINDINGS_FILE || undefined,
	});
	console.log(result.stdout);
	process.exitCode = result.exitCode;
}

async function cmdMistakes(args: string[]): Promise<void> {
	const [action, ...rest] = args;
	if (action !== "ingest") usage();
	let repo: string | undefined;
	let root: string | undefined;
	for (let i = 0; i < rest.length; i++) {
		const a = rest[i];
		if (a === "--repo") repo = requireValue(rest, i++, a);
		else if (a === "--root") root = requireValue(rest, i++, a);
		else fatal(`Unknown argument: ${a}`);
	}
	if (repo !== undefined && !/^[^/\s]+\/[^/\s]+$/.test(repo)) {
		fatal(`--repo must be <owner>/<name>, got: ${repo}`);
	}
	const result = await ingest({ root: root ?? mistakesRoot(), repo });
	console.log(
		[
			`resolved by review row: ${result.resolved.byReviewRow}`,
			`resolved by transcript: ${result.resolved.byTranscript}`,
			`unresolved: ${result.unresolved}`,
			`no-mistakes events: ${result.events}`,
			`file: ${result.file ?? "(nothing new)"}`,
		].join("\n"),
	);
}

async function cmdVerifierSpike(args: string[]): Promise<void> {
	await primePrices({ file: defaultPricingFile() });
	process.exitCode = await runVerifierSpike(args, {
		fixturesDir: defaultFixturesDir(import.meta.url),
		cacheDir:
			process.env.AI_REVIEW_VERIFIER_SPIKE_DIR ??
			join(homedir(), ".ai-review", "verifier-spike"),
		out: (line) => {
			console.log(line);
		},
		fetchFile: async (ref) => {
			const token = process.env.GITHUB_TOKEN;
			if (!token) fatal("GITHUB_TOKEN is required to read each finding's file");
			try {
				const res = await new Octokit({ auth: token }).request(
					"GET /repos/{owner}/{repo}/contents/{path}",
					{
						owner: ref.owner,
						repo: ref.repo,
						path: ref.path,
						ref: ref.sha,
						headers: { accept: "application/vnd.github.raw+json" },
					},
				);
				return typeof res.data === "string" ? res.data : null;
			} catch (error) {
				if ((error as { status?: number }).status === 404) return null;
				throw error;
			}
		},
		call: modelCall(),
		costOf: computeCost,
	});
}

async function cmdReplay(args: string[]): Promise<void> {
	process.exitCode = await runReplay(args);
}

export async function main(): Promise<void> {
	const [sub, ...rest] = process.argv.slice(2);

	// The `creds` subcommand manages the Keychain directly and never reads
	// the vars resolveCliCredentials would populate — skip that round-trip
	// entirely rather than resolving values `creds` won't use.
	// Offline `replay` needs no credentials either; only `--live` does.
	const needsCreds =
		sub !== "creds" &&
		sub !== "mistakes" &&
		(sub !== "replay" || rest.includes("--live"));
	const needsPrices =
		(sub !== undefined && ["review", "audit", "gate", "watch"].includes(sub)) ||
		(sub === "replay" &&
			["--live", "--experiment", "--seeds", "--adjudicate"].some((f) =>
				rest.includes(f),
			));
	if (needsPrices) {
		await primePrices({ file: defaultPricingFile() });
	}
	if (needsCreds) {
		// Populate process.env from the Keychain/XDG fallback before any
		// subcommand runs, so createApp()/getConfig() see credentials even when
		// the globally npm-linked binary is invoked from outside this repo.
		await resolveCliCredentials();
	}

	if (sub === "classify") return cmdClassify(rest);
	if (sub === "trends") return cmdTrends(rest);
	if (sub === "propose") return cmdPropose(rest);

	if (sub === "review") {
		enableAgentLogFile();
		return cmdReview(rest);
	}
	if (sub === "audit") {
		enableAgentLogFile();
		return cmdAudit(rest);
	}
	if (sub === "ready") return cmdReady(rest);
	if (sub === "gate") {
		enableAgentLogFile();
		return cmdGate(rest);
	}
	if (sub === "watch") {
		enableAgentLogFile();
		return cmdWatch(rest);
	}
	if (sub === "creds") return cmdCreds(rest);
	if (sub === "replay") return cmdReplay(rest);
	if (sub === "verifier-spike") return cmdVerifierSpike(rest);
	if (sub === "mistakes") return cmdMistakes(rest);
	if (sub === "backfill") return cmdBackfill(rest);
	if (sub === "unrated") return cmdUnrated(rest);
	if (sub === "skill-outcomes") return cmdSkillOutcomes(rest);
	if (sub?.includes("/")) return cmdLegacyRemote([sub, ...rest]); // back-compat
	usage();
}

// Only run when this file is the actual entrypoint (`ai-review ...` / `node
// dist/cli.js ...`), not when something imports a function from it (e.g.
// tests) — importing used to unconditionally re-parse `process.argv` and
// dispatch a real subcommand, which is why this file had zero test coverage.
// `realpath` handles the npm-bin case, where `process.argv[1]` is the
// `node_modules/.bin/ai-review` symlink rather than `dist/cli.js` itself.
function isCliEntrypoint(): boolean {
	const invoked = process.argv[1];
	if (!invoked) return false;
	try {
		return realpathSync(invoked) === fileURLToPath(new URL(import.meta.url));
	} catch (error) {
		// A missing symlink target (ENOENT) is the one case worth staying
		// quiet about — it's indistinguishable from "not the entrypoint" from
		// here. Anything else (EPERM, EIO, a malformed import.meta.url) means
		// the CLI is about to silently no-op with zero output, which is worse
		// than the unguarded behavior this check replaced — log it so that's
		// visible instead of a mysterious empty invocation.
		const code = (error as NodeJS.ErrnoException)?.code;
		if (code !== "ENOENT") {
			console.error(
				"[cli] isCliEntrypoint: could not resolve invocation path",
				error,
			);
		}
		return false;
	}
}

if (isCliEntrypoint()) {
	main().catch((error: unknown) => {
		console.error("Fatal:", error instanceof Error ? error.message : error);
		process.exit(1);
	});
}
