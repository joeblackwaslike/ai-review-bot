import type { AppConfig } from "../config.js";
import { lookupPrice, normalizeModelId, type PriceTable } from "../pricing.js";
import { PR_FILE_LIST_CAP } from "../prompt.js";
import type { ProviderName } from "../providers/names.js";
import {
	ignoredNotice,
	ignoreMatcher,
	ignoreRejectedNotice,
	type RepoOverrides,
	repoRulesNotice,
} from "../repo-config/merge.js";
import {
	buildValidLinesByPath,
	type PullFile,
	type PullRequestReview,
	parseRawDiff,
	partitionPriorReviews,
	routeForReview,
} from "../review.js";
import { isOwnReview, readMetadataValue } from "../review-metadata.js";
import { JobInputSchema } from "../sandbox-job/protocol.js";
import {
	type AgentStageSource,
	toAgentStageInput,
} from "../sandbox-job/stage-input.js";
import type { ReviewRunMessage } from "../scheduler.js";
import type { RunInput } from "./backend.js";
import type { Preparation } from "./run-sandbox-review.js";
import { isTrustedForSandbox } from "./trust.js";

const SANDBOX_HOME = "/home/vercel-sandbox";
const SANDBOX_PATH = "/usr/local/bin:/usr/bin:/bin";
const STAGE_RESERVE_MS = 60_000;

interface PrOctokit {
	request<T>(
		route: string,
		params: Record<string, unknown>,
	): Promise<{ data: T }>;
	paginate<T>(route: string, params: Record<string, unknown>): Promise<T[]>;
}

interface PullDetails {
	draft?: boolean;
	title?: string;
	body?: string | null;
	additions?: number;
	deletions?: number;
	changed_files?: number;
	labels?: { name: string }[];
	author_association?: string;
	user?: { login?: string; type?: string } | null;
	head?: { sha?: string; repo?: { id?: number } | null };
	base?: {
		sha?: string;
		repo?: { id?: number; private?: boolean; default_branch?: string };
	};
}

interface Permission {
	permission?: string;
	user?: { login?: string; type?: string } | null;
}

export interface PrepareOptions {
	octokit: PrOctokit;
	config: Pick<
		AppConfig,
		| "reviewEnabled"
		| "reviewCommentPrefix"
		| "appSlug"
		| "reviewer"
		| "agentConcurrency"
		| "agentBudgetMs"
		| "diffBudgetChars"
		| "tier2Enabled"
		| "feedbackEnabled"
	>;
	loadOverrides(changedPaths?: readonly string[]): Promise<{
		overrides?: RepoOverrides | undefined;
		note?: string | undefined;
	}>;
	jobBudgetMs: number;
	root: string;
	requestStartedAtMs?: number | undefined;
}

/** The sender's permission could not be read for a reason worth a retry. It carries the fallback reason it ends in. */
export class PermissionLookupError extends Error {
	readonly reason = "sender_permission_unavailable";
	constructor(
		readonly status: number | undefined,
		options?: ErrorOptions,
	) {
		super(
			`sender permission lookup failed (status ${status ?? "none"})`,
			options,
		);
		this.name = "PermissionLookupError";
	}
}

const diffOnly = (reason: string): Preparation => ({
	kind: "diff-only",
	reason,
});

async function loadFiles(
	octokit: PrOctokit,
	message: ReviewRunMessage,
): Promise<PullFile[]> {
	const { owner, repo, pullNumber } = message;
	const files = await octokit.paginate<PullFile>(
		"GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
		{ owner, repo, pull_number: pullNumber },
	);
	if (files.every((file) => file.patch)) return files;
	try {
		const { data: rawDiff } = await octokit.request<string>(
			"GET /repos/{owner}/{repo}/pulls/{pull_number}",
			{
				owner,
				repo,
				pull_number: pullNumber,
				headers: { accept: "application/vnd.github.diff" },
			},
		);
		const patches = parseRawDiff(rawDiff);
		for (const file of files) {
			const patch = file.patch ?? patches.get(file.filename);
			if (patch) file.patch = patch;
		}
	} catch (error) {
		console.warn("sandbox admission: raw diff unavailable", {
			error: error instanceof Error ? error.name : "Error",
		});
	}
	return files;
}

async function mergeBaseOf(
	octokit: PrOctokit,
	message: ReviewRunMessage,
	baseSha: string,
): Promise<string | null> {
	try {
		const { data } = await octokit.request<{
			merge_base_commit?: { sha?: string };
		}>("GET /repos/{owner}/{repo}/compare/{basehead}", {
			owner: message.owner,
			repo: message.repo,
			basehead: `${baseSha}...${message.headSha}`,
			per_page: 1,
		});
		return data.merge_base_commit?.sha ?? null;
	} catch (error) {
		console.warn("sandbox admission: merge base unavailable", {
			error: error instanceof Error ? error.name : "Error",
			status: (error as { status?: number }).status,
		});
		return null;
	}
}

function pricingFor(models: { provider: ProviderName; model: string }[]) {
	const table: PriceTable = {};
	for (const { provider, model } of models) {
		const price = lookupPrice(`${provider}/${model}`, 0);
		if (price) table[normalizeModelId(`${provider}/${model}`)] = price;
	}
	return table;
}

/**
 * Builds the sandbox admission and run inputs for one message. Every trust input
 * is fetched here, never taken from the queued message: the PR from
 * `pulls.get`, whose `head.sha` must equal the message's or the run is
 * superseded, and the sender's permission from the collaborator-permission
 * endpoint. A missing value, an untrusted PR, a draft, a disabled reviewer, a
 * review already posted at this head, a tier the reviewer skips, or the bot's
 * own standing `CHANGES_REQUESTED` review selects the diff-only path, which
 * can act on each of those. The stage is a first full review with no ledger:
 * sandbox runs carry no prior findings and resolve nothing.
 */
export function createPrepare(options: PrepareOptions) {
	const { octokit, config } = options;
	return async function prepare(
		message: ReviewRunMessage,
	): Promise<Preparation> {
		const { owner, repo, pullNumber, runId } = message;
		if (!config.reviewEnabled) return diffOnly("review_disabled");
		const { data: pr } = await octokit.request<PullDetails>(
			"GET /repos/{owner}/{repo}/pulls/{pull_number}",
			{ owner, repo, pull_number: pullNumber },
		);
		if (pr.head?.sha !== message.headSha) return { kind: "superseded" };
		if (pr.draft) return diffOnly("draft");

		const author = pr.user;
		const baseRepo = pr.base?.repo;
		if (
			typeof author?.login !== "string" ||
			typeof author.type !== "string" ||
			typeof baseRepo?.id !== "number" ||
			typeof baseRepo.default_branch !== "string" ||
			typeof pr.base?.sha !== "string" ||
			typeof pr.title !== "string" ||
			typeof pr.additions !== "number" ||
			typeof pr.deletions !== "number" ||
			typeof pr.changed_files !== "number"
		)
			return diffOnly("incomplete_pull_request");

		const senderLogin = message.sender?.login;
		if (!senderLogin) return diffOnly("no_sender");
		let permission: Permission;
		try {
			permission = (
				await octokit.request<Permission>(
					"GET /repos/{owner}/{repo}/collaborators/{username}/permission",
					{ owner, repo, username: senderLogin },
				)
			).data;
		} catch (error) {
			const status = (error as { status?: number }).status;
			console.warn("sandbox admission: sender permission lookup failed", {
				runId,
				status,
				error: error instanceof Error ? error.name : "Error",
			});
			if (status === undefined || status >= 500 || status === 429)
				throw new PermissionLookupError(status, { cause: error });
			return diffOnly("sender_permission_unavailable");
		}
		const level = permission.permission;
		if (
			(level !== "admin" &&
				level !== "write" &&
				level !== "read" &&
				level !== "none") ||
			typeof permission.user?.login !== "string" ||
			typeof permission.user.type !== "string"
		)
			return diffOnly("sender_permission_incomplete");
		const trusted = isTrustedForSandbox({
			sender: {
				login: permission.user.login,
				type: permission.user.type,
				permission: level,
			},
			author: { login: author.login, type: author.type },
			authorAssociation: pr.author_association,
			headRepoId: pr.head?.repo?.id ?? null,
			baseRepoId: baseRepo.id,
		});
		if (!trusted) return diffOnly("untrusted");

		const reviews = await octokit.paginate<PullRequestReview>(
			"GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
			{ owner, repo, pull_number: pullNumber },
		);
		const ownReviews = reviews.filter((review) =>
			isOwnReview(review.body, {
				commentPrefix: config.reviewCommentPrefix,
				reviewer: config.reviewer,
				appSlug: config.appSlug,
				login: review.user?.login,
			}),
		);
		const verdict = ownReviews
			.filter(
				(r) => r.state && r.state !== "COMMENTED" && r.state !== "PENDING",
			)
			.at(-1)?.state;
		if (verdict === "CHANGES_REQUESTED")
			return diffOnly("standing_changes_requested");
		if (
			ownReviews.some(
				(r) => readMetadataValue(r.body ?? "", "sha") === message.headSha,
			)
		)
			return diffOnly("already_reviewed");

		const listedFiles = await loadFiles(octokit, message);
		const { overrides } = await options.loadOverrides(
			listedFiles.map((file) => file.filename),
		);
		if (overrides?.reviewerDisabled) return diffOnly("reviewer_disabled");
		const { matches: isIgnored } = ignoreMatcher(overrides?.ignorePaths ?? []);
		const files = listedFiles.filter((file) => !isIgnored(file.filename));
		if (listedFiles.length > 0 && files.length === 0)
			return diffOnly("all_files_ignored");
		const labels = pr.labels?.map((label) => label.name) ?? [];
		const route = routeForReview(
			{
				additions: pr.additions,
				deletions: pr.deletions,
				labels,
				reviewer: config.reviewer,
				repoOverrides: overrides,
			},
			files,
		);
		if (!route.runs) return diffOnly("tier_skipped");

		const reviewCountBase = Math.max(
			0,
			...ownReviews.map((r) =>
				Number(
					readMetadataValue(r.body ?? "", "review")?.match(/^\d+$/)?.[0] ?? 0,
				),
			),
		);
		const { priorBotReviews, priorOwnReview } = partitionPriorReviews(reviews, {
			headSha: message.headSha,
			commentPrefix: config.reviewCommentPrefix,
			reviewer: config.reviewer,
			appSlug: config.appSlug,
		});
		const providers = [
			...new Set(
				[
					route.selection,
					route.summarySelection,
					route.triageSelection,
					route.revalidateSelection,
				].map((selection) => selection.provider),
			),
		];
		const source: AgentStageSource = {
			owner,
			repo,
			pullNumber,
			headSha: message.headSha,
			title: pr.title,
			body: pr.body ?? null,
			additions: pr.additions,
			deletions: pr.deletions,
			changedFiles: pr.changed_files,
			labels,
			commentPrefix: config.reviewCommentPrefix,
			...(config.appSlug === undefined ? {} : { appSlug: config.appSlug }),
			extraInstructions: "",
			force: false,
			reviewer: config.reviewer,
			feedbackEnabled: config.feedbackEnabled,
			agentConcurrency: config.agentConcurrency,
			agentBudgetMs: Math.min(
				config.agentBudgetMs,
				options.jobBudgetMs - STAGE_RESERVE_MS,
			),
			...(options.requestStartedAtMs === undefined
				? {}
				: { requestStartedAtMs: options.requestStartedAtMs }),
			...(config.diffBudgetChars === undefined
				? {}
				: { diffBudgetChars: config.diffBudgetChars }),
			tier2Enabled: config.tier2Enabled,
			...(overrides ? { repoOverrides: overrides } : {}),
			files,
			scopedFiles: files,
			fileListComplete:
				listedFiles.length >= pr.changed_files &&
				listedFiles.length < PR_FILE_LIST_CAP,
			priorBotReviews,
			priorOwnReview,
			hasOwnReview: ownReviews.length > 0,
			needsFreshApprove: false,
			customPrompt: route.customPrompt,
			selection: route.selection,
			routedTier: route.routedTier,
			summarySelection: route.summarySelection,
			state: null,
			priorPending: [],
			scheduledPending: [],
			pendingOnly: false,
			skipVerdict: "COMMENT",
			incrementalPass: false,
			scope: "scope: full (first review)",
			priorSha: "",
			reviewCountBase,
			survivingPrior: [],
			retiredPrior: [],
			resolvedKeys: new Set(),
			resolvedNowIds: new Set(),
			resolvedThisRound: [],
			ledgerSnapshot: null,
		};
		const pricing = pricingFor([
			route.selection,
			route.summarySelection,
			route.triageSelection,
			route.revalidateSelection,
		]);
		const runInput: RunInput = {
			runId,
			providers,
			repoId: baseRepo.id,
			owner,
			repo,
			private: baseRepo.private === true,
			prNumber: pullNumber,
			defaultBranch: baseRepo.default_branch,
			baseSha: pr.base.sha,
			headSha: message.headSha,
			mergeBase: await mergeBaseOf(octokit, message, pr.base.sha),
			trust: "trusted",
			trustedSha: null,
			excludePaths: [],
		};
		const jobInput = JobInputSchema.parse({
			version: 1,
			runId,
			pr: {
				number: pullNumber,
				headSha: message.headSha,
				baseSha: pr.base.sha,
				trusted: true,
			},
			repo: {
				id: baseRepo.id,
				url: `https://github.com/${owner}/${repo}.git`,
				defaultBranch: baseRepo.default_branch,
			},
			toolEnv: { home: SANDBOX_HOME, root: options.root, path: SANDBOX_PATH },
			budgets: { jobMs: options.jobBudgetMs },
			stage: JSON.parse(JSON.stringify(toAgentStageInput(source, pricing))),
		});
		return {
			kind: "ready",
			run: {
				runInput,
				jobInput,
				trustedDiff: {
					files: files.map((file) => file.filename),
					diffLines: buildValidLinesByPath(files),
				},
				trusted: {
					commentPrefix: config.reviewCommentPrefix,
					reviewCount: reviewCountBase + 1,
					headSha: message.headSha,
					reviewer: config.reviewer,
					model: `${route.selection.provider}/${route.selection.model}`,
					notices: [
						ignoredNotice(listedFiles.length - files.length),
						ignoreRejectedNotice(overrides?.ignorePathsRejected ?? 0),
						repoRulesNotice(overrides?.reviewRules?.notes ?? []),
					].filter((line): line is string => line !== null),
				},
			},
		};
	};
}
