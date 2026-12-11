import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import type { App } from "octokit";
import { capAdvisoryOutcome } from "./advisory.js";
import { logAgentRecords, toRecord } from "./agent-log.js";
import {
	createHeadBranch,
	ensureOrphanBase,
	type OctokitLike,
	openDraftPr,
	postProviderReview,
} from "./audit-pr.js";
import {
	PROVIDERS,
	type Provider,
	type ResolvedAuth,
	resolveAnthropicAuth,
	resolveOpenAIAuth,
} from "./auth.js";
import { mapWithConcurrency } from "./concurrency.js";
import { parseAgentConcurrency } from "./config.js";
import { logReviewRun } from "./mistakes/capture.js";
import type { MistakeLog } from "./mistakes/log.js";
import type { AgentReview } from "./mistakes/types.js";
import { computeAggregateCost } from "./models.js";
import { buildAuditUserMessage } from "./prompt.js";
import {
	allocateReportPath,
	formatReviewReport,
	type ReviewReportMeta,
} from "./report.js";
import {
	type ModelReview,
	mergeReviews,
	runAgent,
	severityBadge,
	TIER1_SKILLS,
} from "./review.js";
import { type LegacyProvider, reviewerFromLegacy } from "./reviewer-id.js";
import {
	AGENT_DEADLINE_MS,
	type AgentRunEvent,
} from "./reviewer-tools/loop.js";
import type { ToolEnv } from "./reviewer-tools/tool-set.js";
import { type ModelSelection, routeModel } from "./router.js";
import {
	type AuditFile,
	collectFilesFromCommit,
	collectFilesFromLocal,
	type FileMode,
	hasCodeExtension,
} from "./sources.js";

export interface AuditParams {
	app: App;
	owner: string;
	repo: string;
	ref?: string | undefined;
	extraInstructions?: string | undefined;
	dryRun?: boolean | undefined;
	provider?: LegacyProvider | undefined;
}

const BATCH_BYTES = 150 * 1024;

function batchFiles(files: AuditFile[]): AuditFile[][] {
	const batches: AuditFile[][] = [];
	let current: AuditFile[] = [];
	let bytes = 0;
	for (const f of files) {
		const size = Buffer.byteLength(f.content, "utf8");
		if (bytes + size > BATCH_BYTES && current.length > 0) {
			batches.push(current);
			current = [f];
			bytes = size;
		} else {
			current.push(f);
			bytes += size;
		}
	}
	if (current.length > 0) batches.push(current);
	return batches;
}

export interface PassUsage {
	promptTokens: number;
	cachedPromptTokens?: number | undefined;
	completionTokens: number;
	cachedInputTokens?: number | undefined;
	reasoningTokens?: number | undefined;
}

function tier1SkillAt(index: number): string {
	const skill = TIER1_SKILLS[index];
	if (skill === undefined) {
		throw new Error(`no tier-1 skill at index ${index}`);
	}
	return skill;
}

function sumUsage(into: PassUsage, u: PassUsage): void {
	into.promptTokens += u.promptTokens;
	into.completionTokens += u.completionTokens;
	if (u.cachedPromptTokens !== undefined)
		into.cachedPromptTokens =
			(into.cachedPromptTokens ?? 0) + u.cachedPromptTokens;
	if (u.cachedInputTokens !== undefined)
		into.cachedInputTokens =
			(into.cachedInputTokens ?? 0) + u.cachedInputTokens;
	if (u.reasoningTokens !== undefined)
		into.reasoningTokens = (into.reasoningTokens ?? 0) + u.reasoningTokens;
}

export async function runAuditPass(opts: {
	files: AuditFile[];
	selection: ModelSelection;
	extraInstructions: string;
	meta: { owner: string; repo: string; ref: string };
	auth?: ResolvedAuth | undefined;
	/** Computed notes placed after the repo context of every audit message. */
	diffModelSection?: string | undefined;
	/** Reviewer tools for the tool loop, handed to every agent; inert unless `REVIEWER_TUNING.toolLoop` is on. */
	tools?: ToolEnv | undefined;
}): Promise<{
	review: ModelReview;
	usage: PassUsage;
	/** How many agent calls actually returned findings, across every batch.
	 * `review` being empty is ambiguous on its own — it means either "nothing
	 * to flag" or "nothing ran successfully"; callers need this to tell them
	 * apart instead of reporting a failed pass as a clean one. */
	agentsSucceeded: number;
	/** How many agent calls were dispatched, across every batch. Zero here
	 * means a legitimate empty scope (no files matched) — callers must gate
	 * an `agentsSucceeded === 0` failure check on this being nonzero first,
	 * or an empty-but-valid pass misreports as "every agent failed". */
	agentsAttempted: number;
	/** Paths in batches where every agent failed. They got no review coverage even when other batches succeeded. */
	failedFiles: string[];
	agentReviews: { skill: string; review: ModelReview }[];
	/** Tokens per skill (same names as `agentReviews`); values sum to `usage`. */
	usageBySkill: Record<string, PassUsage>;
	/** One event per agent that ran the tool loop. */
	agentRuns: AgentRunEvent[];
}> {
	const {
		files,
		selection,
		extraInstructions,
		meta,
		auth,
		diffModelSection,
		tools,
	} = opts;
	const agentRuns: AgentRunEvent[] = [];
	const reviews: ModelReview[] = [];
	const agentReviews: { skill: string; review: ModelReview }[] = [];
	const usage: PassUsage = { promptTokens: 0, completionTokens: 0 };
	const usageBySkill: Record<string, PassUsage> = {};
	const addUsage = (skill: string, u: PassUsage) => {
		const entry = usageBySkill[skill] ?? {
			promptTokens: 0,
			completionTokens: 0,
		};
		usageBySkill[skill] = entry;
		sumUsage(entry, u);
		sumUsage(usage, u);
	};
	let agentsSucceeded = 0;
	let agentsAttempted = 0;
	const failedFiles: string[] = [];

	const batches = batchFiles(files);
	const deadline = tools ? { atMs: Date.now() + AGENT_DEADLINE_MS } : undefined;

	for (const [batchIdx, batch] of batches.entries()) {
		// stderr so machine-readable --json stdout stays clean.
		console.error(
			`  Batch ${batchIdx + 1}/${batches.length}: ${batch.length} files`,
		);
		const userMessage = buildAuditUserMessage({
			owner: meta.owner,
			repo: meta.repo,
			ref: meta.ref,
			extraInstructions,
			files: batch,
			...(diffModelSection ? { diffModelSection } : {}),
		});
		const concurrency = parseAgentConcurrency();
		const outcomes = await mapWithConcurrency(
			TIER1_SKILLS,
			concurrency,
			async (skill) =>
				capAdvisoryOutcome(
					skill,
					await runAgent(skill, userMessage, selection, extraInstructions, {
						auth,
						...(tools ? { tools } : {}),
						...(deadline ? { deadline } : {}),
					}),
				),
		);
		agentsAttempted += outcomes.length;
		const messages: Record<string, string> = {};
		const stacks: Record<string, string> = {};
		// mapWithConcurrency returns outcomes in input order, so index i is TIER1_SKILLS[i].
		const records = outcomes.map((o, i) => {
			const skillPath = tier1SkillAt(i);
			const name = skillPath.split("/").pop() ?? skillPath;
			if (o.status === "error" && o.message !== undefined) {
				messages[name] = o.message;
			}
			if (o.status === "error" && o.stack !== undefined) stacks[name] = o.stack;
			return toRecord(name, 1, o);
		});
		logAgentRecords(records, {
			owner: meta.owner,
			repo: meta.repo,
			pr: 0,
			sha: meta.ref,
			provider: selection.provider,
			reviewer: reviewerFromLegacy(selection.provider),
			model: selection.model,
			messages,
			stacks,
		});
		let batchSucceeded = 0;
		for (const [i, o] of outcomes.entries()) {
			const skillPath = tier1SkillAt(i);
			const skillName = (skillPath.split("/").pop() ?? skillPath).replace(
				/\.md$/,
				"",
			);
			if (
				(o.status === "error" ||
					o.status === "skipped" ||
					o.status === "rate_limited" ||
					o.status === "quota_exhausted") &&
				o.usage
			) {
				addUsage(skillName, o.usage);
			}
			if (o.status === "ok") {
				reviews.push(o.review);
				const file = skillPath.split("/").pop() ?? skillPath;
				agentReviews.push({
					skill: file.replace(/\.md$/, ""),
					review: o.review,
				});
				addUsage(skillName, o.usage);
				if (o.agentRun) agentRuns.push(o.agentRun);
				batchSucceeded += 1;
			}
		}
		agentsSucceeded += batchSucceeded;
		if (batchSucceeded === 0) {
			failedFiles.push(...batch.map((f) => f.path));
			console.error(
				`  Batch ${batchIdx + 1}/${batches.length}: every agent failed (0/${outcomes.length} succeeded) — its ${batch.length} file(s) got no real review coverage this batch.`,
			);
		}
	}

	const review =
		reviews.length === 0
			? {
					event: "COMMENT" as const,
					general_findings: [],
					inline_comments: [],
				}
			: mergeReviews(reviews);
	return {
		review,
		usage,
		agentsSucceeded,
		agentsAttempted,
		failedFiles,
		agentReviews,
		usageBySkill,
		agentRuns,
	};
}

const PATH_LIST_CAP = 50;

function cleanPath(p: string): string {
	return p.replaceAll(/[`\p{Cc}]/gu, "");
}

function listPaths(paths: string[]): string {
	const shown = paths.slice(0, PATH_LIST_CAP).map(cleanPath).join(", ");
	const more = paths.length - PATH_LIST_CAP;
	return more > 0 ? `${shown} and ${more} more` : shown;
}

export async function auditRepo({
	app,
	owner,
	repo,
	ref: refParam,
	extraInstructions = "",
	dryRun = false,
	provider = "anthropic",
}: AuditParams): Promise<void> {
	// Resolve installation and get per-installation octokit
	const { data: installation } = await app.octokit.request(
		"GET /repos/{owner}/{repo}/installation",
		{ owner, repo },
	);
	const octokit = await app.getInstallationOctokit(installation.id);

	// Resolve ref to a concrete branch/SHA
	let ref = refParam;
	if (!ref) {
		const { data: repoData } = await octokit.request(
			"GET /repos/{owner}/{repo}",
			{ owner, repo },
		);
		ref = repoData.default_branch;
	}

	// Fetch the complete recursive file tree
	const { data: treeData } = await octokit.request(
		"GET /repos/{owner}/{repo}/git/trees/{tree_sha}",
		{ owner, repo, tree_sha: ref, recursive: "1" },
	);

	if (treeData.truncated) {
		console.warn(
			"Warning: file tree was truncated — large repos may be partially audited.",
		);
	}

	const blobPaths = (treeData.tree as Array<{ type?: string; path?: string }>)
		.filter((e) => e.type === "blob" && e.path && hasCodeExtension(e.path))
		.map((e) => e.path as string);

	console.log(
		`Found ${blobPaths.length} code files in ${owner}/${repo}@${ref}`,
	);

	// Fetch file contents in parallel batches of 20
	const FETCH_BATCH_SIZE = 20;
	const files: AuditFile[] = [];
	const unfetched: string[] = [];
	const skipped: string[] = [];
	let firstFetchError: string | undefined;

	for (let i = 0; i < blobPaths.length; i += FETCH_BATCH_SIZE) {
		const slice = blobPaths.slice(i, i + FETCH_BATCH_SIZE);
		const results = await Promise.allSettled(
			slice.map(async (path) => {
				const { data } = await octokit.request(
					"GET /repos/{owner}/{repo}/contents/{path}",
					{ owner, repo, path, ref: ref as string },
				);
				const file = data as { content?: string; encoding?: string };
				if (file.encoding === "base64" && file.content) {
					return {
						path,
						content: Buffer.from(
							file.content.replaceAll("\n", ""),
							"base64",
						).toString("utf-8"),
					};
				}
				return null;
			}),
		);
		for (const [j, r] of results.entries()) {
			const path = slice[j];
			if (path === undefined) continue;
			if (r.status === "rejected") {
				unfetched.push(path);
				firstFetchError ??=
					r.reason instanceof Error ? r.reason.message : String(r.reason);
			} else if (r.value) files.push(r.value);
			else skipped.push(path);
		}
	}

	console.log(`Fetched ${files.length} files`);
	if (skipped.length > 0) {
		console.warn(
			`${skipped.length} file(s) skipped (empty or too large): ${listPaths(skipped)}`,
		);
	}
	if (unfetched.length > 0) {
		console.warn(
			`Could not fetch ${unfetched.length} file(s), they were not audited (first error: ${firstFetchError}): ${listPaths(unfetched)}`,
		);
	}
	if (files.length === 0 && unfetched.length > 0) {
		throw new Error(
			`Could not fetch any of the ${blobPaths.length} code file(s) in ${owner}/${repo}@${ref} (first error: ${firstFetchError}) — refusing to report this as a clean audit.`,
		);
	}

	const selection = routeModel(
		{ additions: 0, deletions: 0, filePaths: blobPaths, labels: [] },
		provider,
	);

	console.log(`Running agents over ${files.length} file(s)...`);

	const {
		review: merged,
		agentsSucceeded,
		agentsAttempted,
		failedFiles,
	} = await runAuditPass({
		files,
		selection,
		extraInstructions,
		meta: { owner, repo, ref },
	});
	if (agentsAttempted > 0 && agentsSucceeded === 0) {
		throw new Error(
			`No review agent completed successfully (0/${agentsAttempted}) — refusing to report this as a clean audit. Check provider credentials/logs and retry.`,
		);
	}
	if (failedFiles.length > 0) {
		console.warn(
			`${failedFiles.length} file(s) got no review because every agent failed on their batch: ${listPaths(failedFiles)}`,
		);
	}
	const notAudited = [...unfetched, ...failedFiles];
	if (
		merged.general_findings.length === 0 &&
		merged.inline_comments.length === 0
	) {
		console.log(
			notAudited.length > 0
				? `No findings in the audited files; ${notAudited.length} file(s) were not audited: ${listPaths(notAudited)}`
				: "No findings.",
		);
		return;
	}

	const date = new Date().toISOString().slice(0, 10);
	const body = formatAuditIssue({
		merged,
		owner,
		repo,
		ref,
		date,
		fileCount: files.length - failedFiles.length,
		notAudited,
		skipped,
	});

	if (dryRun) {
		console.log("\n--- AUDIT REPORT ---\n");
		console.log(body);
		return;
	}

	const { data: issue } = await octokit.request(
		"POST /repos/{owner}/{repo}/issues",
		{ owner, repo, title: `Code Audit Report — ${date}`, body },
	);
	console.log(
		`\nAudit issue created: ${(issue as { html_url: string }).html_url}`,
	);
}

function formatAuditIssue({
	merged,
	owner,
	repo,
	ref,
	date,
	fileCount,
	notAudited = [],
	skipped = [],
}: {
	merged: ModelReview;
	owner: string;
	repo: string;
	ref: string;
	date: string;
	fileCount: number;
	notAudited?: string[];
	skipped?: string[];
}): string {
	const lines: string[] = [
		"## Code Audit Report",
		"",
		`**Repository:** ${owner}/${repo} &nbsp; **Ref:** ${ref} &nbsp; **Date:** ${date}`,
	];

	if (merged.general_findings.length > 0) {
		lines.push("", "### Findings");
		for (const [i, f] of merged.general_findings.entries()) {
			lines.push(
				"",
				`${i + 1}. ${severityBadge(f.severity)} **${f.title}**`,
				"",
				`   ${f.body}`,
			);
		}
	}

	if (merged.inline_comments.length > 0) {
		lines.push(
			"",
			"### Inline Notes",
			"",
			"| File | Line | Comment |",
			"|------|------|---------|",
		);
		for (const c of merged.inline_comments) {
			const truncated = c.body.slice(0, 120).replaceAll(/[|\n]/g, " ");
			lines.push(
				`| \`${c.path}\` | ${c.line} | **${c.title}**: ${truncated} |`,
			);
		}
	}

	if (notAudited.length > 0 || skipped.length > 0) {
		lines.push("", "### Not audited");
		const section = (label: string, paths: string[]) => {
			if (paths.length === 0) return;
			const more = paths.length - PATH_LIST_CAP;
			lines.push(
				"",
				`${label} (${paths.length}):`,
				"",
				...paths.slice(0, PATH_LIST_CAP).map((p) => `- \`${cleanPath(p)}\``),
				...(more > 0 ? [`- and ${more} more`] : []),
			);
		};
		section(
			"Fetch failed or every review agent failed on their batch",
			notAudited,
		);
		section("Skipped (empty or too large)", skipped);
	}

	lines.push(
		"",
		"---",
		`*Generated by [ai-review-bot](https://github.com/joeblackwaslike/ai-review-bot) — ${fileCount} files reviewed*`,
	);

	return lines.join("\n");
}

export interface AuditMeta {
	owner: string;
	repo: string;
	ref: string;
	provider: LegacyProvider;
	model: string;
	fileCount: number;
	pr?: number;
}

export function formatAuditJson(opts: {
	review: ModelReview;
	meta: AuditMeta;
}): string {
	return JSON.stringify({ meta: opts.meta, review: opts.review }, null, 2);
}

export async function writeArtifacts(opts: {
	outDir: string;
	perProvider: Array<{ review: ModelReview; meta: AuditMeta }>;
	markdown: string;
}): Promise<string[]> {
	await mkdir(opts.outDir, { recursive: true });
	const written: string[] = [];
	try {
		for (const entry of opts.perProvider) {
			const file = path.join(opts.outDir, `audit-${entry.meta.provider}.json`);
			await writeFile(file, formatAuditJson(entry), "utf-8");
			written.push(file);
		}
		const md = path.join(opts.outDir, "audit.md");
		await writeFile(md, opts.markdown, "utf-8");
		written.push(md);
	} catch (error) {
		throw new Error(
			`Failed to write audit artifacts to ${opts.outDir}: ${error instanceof Error ? error.message : String(error)}`,
			{ cause: error },
		);
	}
	return written;
}

export interface LocalAuditResult {
	providers: Array<{ provider: LegacyProvider; review: ModelReview }>;
	artifacts: string[];
	pr?: number;
	url?: string;
}

export async function runLocalAudit(opts: {
	cwd: string;
	mode: FileMode;
	outDir: string;
	dryRun: boolean;
	extraInstructions?: string;
	resolvePr?: () => Promise<{
		octokit: OctokitLike;
		owner: string;
		repo: string;
		baseBranch: string;
		postAs: Array<{
			provider: LegacyProvider;
			prefix: string;
			octokit?: OctokitLike;
		}>;
	}>;
}): Promise<LocalAuditResult> {
	const files = await collectFilesFromLocal({ cwd: opts.cwd, mode: opts.mode });
	const filePaths = files.map((f) => f.path);
	const meta = { owner: "local", repo: "local", ref: "working-tree" };
	const extraInstructions = opts.extraInstructions ?? "";

	const providers: LocalAuditResult["providers"] = [];
	const perProvider: Array<{ review: ModelReview; meta: AuditMeta }> = [];
	let totalAgentsSucceeded = 0;
	let totalAgentsAttempted = 0;
	const failedPerPass: Array<Set<string>> = [];

	for (const provider of PROVIDERS) {
		const selection = routeModel(
			{ additions: 0, deletions: 0, filePaths, labels: [] },
			provider,
		);
		const {
			review,
			agentsSucceeded,
			agentsAttempted,
			failedFiles: providerFailed,
		} = await runAuditPass({
			files,
			selection,
			extraInstructions,
			meta,
		});
		totalAgentsSucceeded += agentsSucceeded;
		totalAgentsAttempted += agentsAttempted;
		failedPerPass.push(new Set(providerFailed));
		providers.push({ provider, review });
		perProvider.push({
			review,
			meta: {
				...meta,
				provider,
				model: selection.model,
				fileCount: files.length,
			},
		});
	}

	// Every provider authenticated and ran, but not one agent call across
	// either of them returned a result — a bad/expired key or provider outage
	// that auth alone wouldn't catch. Refuse to write artifacts or open a PR
	// that would otherwise read as "audited, nothing found".
	if (totalAgentsAttempted > 0 && totalAgentsSucceeded === 0) {
		throw new Error(
			`No review agent completed successfully across ${PROVIDERS.length} provider(s) (0/${totalAgentsAttempted}) — refusing to write a clean-looking audit. Check provider credentials/logs and retry.`,
		);
	}

	const failedFiles = new Set(
		[...(failedPerPass[0] ?? [])].filter((f) =>
			failedPerPass.every((pass) => pass.has(f)),
		),
	);
	if (failedFiles.size > 0) {
		console.warn(
			`${failedFiles.size} file(s) got no review because every agent failed on their batch: ${listPaths([...failedFiles])}`,
		);
	}

	const combined = mergeReviews(providers.map((p) => p.review));
	const markdown = formatAuditIssue({
		merged: combined,
		owner: meta.owner,
		repo: meta.repo,
		ref: meta.ref,
		date: new Date().toISOString().slice(0, 10),
		fileCount: files.length - failedFiles.size,
		notAudited: [...failedFiles],
	});
	const artifacts = await writeArtifacts({
		outDir: opts.outDir,
		perProvider,
		markdown,
	});

	if (opts.dryRun) {
		return { providers, artifacts };
	}

	const hasFindings =
		combined.general_findings.length > 0 || combined.inline_comments.length > 0;
	if (!hasFindings || !opts.resolvePr) {
		return { providers, artifacts };
	}

	const ctx = await opts.resolvePr();
	const ORPHAN = "ai-review/empty";
	const head = `ai-review/audit-${Date.now()}`;

	let number: number;
	let url: string;
	let headSha: string;
	// Only the branch/PR-creation calls are guarded by the 403 → issue fallback.
	// A 403 here means contents:write was not granted, so no PR was created.
	// Posting errors (after the PR exists) must propagate normally.
	try {
		await ensureOrphanBase(ctx.octokit, ctx.owner, ctx.repo, ORPHAN);
		await createHeadBranch({
			octokit: ctx.octokit,
			owner: ctx.owner,
			repo: ctx.repo,
			branch: head,
			baseBranch: ctx.baseBranch,
			files,
		});
		const opened = await openDraftPr({
			octokit: ctx.octokit,
			owner: ctx.owner,
			repo: ctx.repo,
			head,
			base: ORPHAN,
			title: `AI audit — ${new Date().toISOString().slice(0, 10)}`,
		});
		number = opened.number;
		url = opened.url;
		headSha = await headShaFor(ctx.octokit, ctx.owner, ctx.repo, head);
	} catch (error) {
		if ((error as { status?: number }).status === 403) {
			console.warn(
				"contents:write not granted — PR path skipped; writing artifacts + issue fallback.",
			);
			try {
				await createOrUpdateAuditIssue({
					octokit: ctx.octokit,
					owner: ctx.owner,
					repo: ctx.repo,
					body: markdown,
				});
			} catch (error_) {
				console.warn(
					`Issue fallback failed for ${ctx.owner}/${ctx.repo} (artifacts in ${opts.outDir}): ${error_ instanceof Error ? error_.message : String(error_)}`,
				);
			}
			return { providers, artifacts };
		}
		throw error;
	}

	const pullFiles = files.map((f) => ({
		filename: f.path,
		status: "added",
		patch: `@@ -0,0 +1,${f.content.split("\n").length} @@\n${f.content
			.split("\n")
			.map((l) => `+${l}`)
			.join("\n")}`,
	}));
	for (const target of ctx.postAs) {
		const review = providers.find(
			(p) => p.provider === target.provider,
		)?.review;
		if (review) {
			await postProviderReview({
				octokit: target.octokit ?? ctx.octokit,
				owner: ctx.owner,
				repo: ctx.repo,
				pullNumber: number,
				headSha,
				files: pullFiles,
				review,
				prefix: target.prefix,
			});
		}
	}
	// persist meta.pr into the JSON artifacts
	for (const entry of perProvider) entry.meta.pr = number;
	await writeArtifacts({ outDir: opts.outDir, perProvider, markdown });
	return { providers, artifacts, pr: number, url };
}

export type ReviewScope =
	| { kind: "changed" }
	| { kind: "full" }
	| { kind: "commit"; sha: string };

export interface LocalReviewResult {
	path: string;
	durationSeconds: number;
	costUsd: number | undefined;
	filesReviewed: number;
	providersRun: Provider[];
	merged: ModelReview;
}

function scopeRef(scope: ReviewScope): string {
	switch (scope.kind) {
		case "changed":
			return "working-tree";
		case "full":
			return "full-tree";
		case "commit":
			return scope.sha;
	}
}

function scopeLabel(scope: ReviewScope): string {
	switch (scope.kind) {
		case "changed":
			return "local-changes";
		case "full":
			return "full-tree";
		case "commit":
			return `commit:${scope.sha}`;
	}
}

export interface ReviewPassResult {
	merged: ModelReview;
	/** Undefined when any model had no known price. */
	costUsd: number | undefined;
	providersRun: Provider[];
	models: string[];
	agentsAttempted: number;
	agentsSucceeded: number;
	providerStats: { provider: Provider; attempted: number; succeeded: number }[];
	agentReviews?: AgentReview[];
}

/**
 * Run every authenticated provider's Tier-1 pass over `files` and merge the
 * results. Writes nothing; throws when no provider authenticates or every
 * agent call fails.
 */
export async function runReviewPasses(opts: {
	files: AuditFile[];
	meta: { owner: string; repo: string; ref: string };
	extraInstructions?: string | undefined;
	resolveAuthFor?: ((p: Provider) => Promise<ResolvedAuth>) | undefined;
}): Promise<ReviewPassResult> {
	const { files, meta } = opts;
	const extraInstructions = opts.extraInstructions ?? "";
	const resolveAuthFor =
		opts.resolveAuthFor ??
		((provider: Provider) =>
			provider === "anthropic" ? resolveAnthropicAuth() : resolveOpenAIAuth());
	const filePaths = files.map((f) => f.path);
	const reviews: ModelReview[] = [];
	const agentReviews: AgentReview[] = [];
	const models: string[] = [];
	const providersRun: Provider[] = [];
	const providerStats: ReviewPassResult["providerStats"] = [];
	let costUsd: number | undefined = 0;
	let agentsSucceeded = 0;
	let agentsAttempted = 0;

	for (const provider of PROVIDERS) {
		let auth: ResolvedAuth;
		try {
			auth = await resolveAuthFor(provider);
		} catch (error) {
			console.error(
				`Skipping ${provider}: ${error instanceof Error ? error.message : String(error)}`,
			);
			continue;
		}
		const selection = routeModel(
			{ additions: 0, deletions: 0, filePaths, labels: [] },
			provider,
		);
		const pass = await runAuditPass({
			files,
			selection,
			extraInstructions,
			meta,
			auth,
		});
		reviews.push(pass.review);
		for (const a of pass.agentReviews) {
			agentReviews.push({ provider, model: selection.model, ...a });
		}
		models.push(selection.model);
		providersRun.push(provider);
		const passCost = computeAggregateCost(pass.usage, selection.model);
		costUsd =
			costUsd === undefined || passCost === undefined
				? undefined
				: costUsd + passCost;
		agentsSucceeded += pass.agentsSucceeded;
		agentsAttempted += pass.agentsAttempted;
		providerStats.push({
			provider,
			attempted: pass.agentsAttempted,
			succeeded: pass.agentsSucceeded,
		});
	}

	if (providersRun.length === 0) {
		throw new Error(
			"No provider could be authenticated. Set OPENAI_API_KEY / ANTHROPIC_API_KEY, or log in with `codex` / `claude`.",
		);
	}

	// Distinct failure mode from the auth check above: every provider
	// authenticated fine, but not one agent call across any of them
	// succeeded — a bad/expired key or provider outage auth alone can't
	// catch. Without this, that reads as "reviewed, nothing found".
	// `agentsAttempted > 0` matters here too: a legitimate empty scope
	// (clean branch, doc-only change) attempts zero agents and must not be
	// misreported as "every agent failed".
	if (agentsAttempted > 0 && agentsSucceeded === 0) {
		throw new Error(
			`Every review agent failed across ${providersRun.length} authenticated provider(s) (0/${agentsAttempted}) — refusing to write a report with no real signal. Check provider status/logs and retry.`,
		);
	}

	return {
		merged: mergeReviews(reviews),
		costUsd,
		providersRun,
		models,
		agentsAttempted,
		agentsSucceeded,
		providerStats,
		agentReviews,
	};
}

/**
 * Run the full local review and write a Markdown report into `docsDir`. Reuses
 * `runAuditPass` per provider, resolves subscription/API-key auth per provider,
 * and records duration + cost in the report front-matter. Writes no PR.
 */
export async function runLocalReview(opts: {
	cwd: string;
	scope: ReviewScope;
	docsDir: string;
	slug: string;
	title: string;
	owner: string;
	repo: string;
	remote: string;
	extraInstructions?: string;
	now?: () => number;
	resolveAuthFor?: (provider: Provider) => Promise<ResolvedAuth>;
	mistakes?: MistakeLog;
	headSha?: string;
}): Promise<LocalReviewResult> {
	const now = opts.now ?? Date.now;
	const resolveAuthFor =
		opts.resolveAuthFor ??
		((provider: Provider) =>
			provider === "anthropic" ? resolveAnthropicAuth() : resolveOpenAIAuth());
	const extraInstructions = opts.extraInstructions ?? "";
	const started = now();

	const files =
		opts.scope.kind === "commit"
			? await collectFilesFromCommit({ cwd: opts.cwd, sha: opts.scope.sha })
			: await collectFilesFromLocal({ cwd: opts.cwd, mode: opts.scope.kind });
	const meta = {
		owner: opts.owner,
		repo: opts.repo,
		ref: scopeRef(opts.scope),
	};

	const {
		merged,
		costUsd,
		providersRun,
		models,
		agentsAttempted,
		agentsSucceeded,
		agentReviews,
	} = await runReviewPasses({
		files,
		meta,
		extraInstructions,
		resolveAuthFor,
	});
	const durationSeconds = Math.round((now() - started) / 1000);
	const date = new Date(now()).toISOString().slice(0, 10);

	const reportMeta: ReviewReportMeta = {
		title: opts.title,
		date,
		timestamp: new Date(now()).toISOString(),
		status: "reviewed",
		scope: scopeLabel(opts.scope),
		remote: opts.remote,
		durationSeconds,
		costUsd,
		providers: providersRun,
		models,
		skills: TIER1_SKILLS.map((s) => s.replace(/\.md$/, "")),
		filesReviewed: files.length,
	};

	const outPath = await allocateReportPath({
		docsDir: opts.docsDir,
		date,
		slug: opts.slug,
	});
	await mkdir(opts.docsDir, { recursive: true });
	await writeFile(
		outPath,
		formatReviewReport({ merged, meta: reportMeta }),
		"utf-8",
	);

	if (opts.mistakes) {
		try {
			logReviewRun({
				log: opts.mistakes,
				headSha: opts.headSha ?? "unknown",
				scope: scopeLabel(opts.scope),
				costUsd: costUsd ?? 0,
				durationSeconds,
				providers: providersRun,
				models,
				agentsAttempted,
				agentsSucceeded,
				reportPath: outPath,
				agentReviews: agentReviews ?? [],
				merged,
				env: process.env,
			});
		} catch (error) {
			console.error(
				`mistake log capture failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}

	return {
		path: outPath,
		durationSeconds,
		costUsd,
		filesReviewed: files.length,
		providersRun,
		merged,
	};
}

async function headShaFor(
	octokit: OctokitLike,
	owner: string,
	repo: string,
	branch: string,
): Promise<string> {
	const { data } = await octokit.request<{ object: { sha: string } }>(
		"GET /repos/{owner}/{repo}/git/ref/{ref}",
		{ owner, repo, ref: `heads/${branch}` },
	);
	return data.object.sha;
}

// Idempotent fallback: reuse the open "Code Audit Report" issue, else create one.
async function createOrUpdateAuditIssue(opts: {
	octokit: OctokitLike;
	owner: string;
	repo: string;
	body: string;
}): Promise<void> {
	const { octokit, owner, repo, body } = opts;
	const title = `Code Audit Report — ${new Date().toISOString().slice(0, 10)}`;
	const { data: open } = await octokit.request<
		Array<{ number: number; title: string }>
	>("GET /repos/{owner}/{repo}/issues", {
		owner,
		repo,
		state: "open",
		labels: "AI audit",
	});
	const existing = open.find((i) => i.title.startsWith("Code Audit Report"));
	if (existing) {
		await octokit.request("PATCH /repos/{owner}/{repo}/issues/{issue_number}", {
			owner,
			repo,
			issue_number: existing.number,
			body,
		});
	} else {
		await octokit.request("POST /repos/{owner}/{repo}/issues", {
			owner,
			repo,
			title,
			body,
			labels: ["AI audit"],
		});
	}
}
