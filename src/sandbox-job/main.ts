import { randomUUID } from "node:crypto";
import {
	mkdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { ZodError } from "zod";
import type { CacheContext } from "../materialize/cache.js";
import { buildEnv } from "../materialize/env.js";
import { GitError } from "../materialize/git.js";
import { botGitconfig } from "../materialize/local-backend.js";
import { openToolsForPr } from "../materialize/open-tools.js";
import { layoutFor } from "../materialize/paths.js";
import { setPriceTable } from "../pricing.js";
import { type AgentStageResult, runReviewAgents } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";
import { seedPlaceholderKeys } from "./placeholder-keys.js";
import {
	AGENT_NAME,
	FindingSchema,
	type FindingsFile,
	FindingsFileSchema,
	type JobInput,
	JobInputSchema,
	type JobStatus,
} from "./protocol.js";
import { redact } from "./redact.js";
import { rebuildAgentStageContext } from "./stage-input.js";

const MAX_FINDING_TEXT = 100_000;
const MAX_ERROR_CHARS = 2000;

/** Seams a test can replace. The job itself uses the defaults. */
export interface JobDeps {
	runStage?: typeof runReviewAgents;
}

async function writeAtomic(
	jobDir: string,
	name: string,
	value: unknown,
): Promise<void> {
	const temp = join(jobDir, `.${name}.${randomUUID()}.tmp`);
	try {
		await writeFile(temp, JSON.stringify(value), { mode: 0o600, flag: "wx" });
		await rename(temp, join(jobDir, name));
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
}

async function readInput(jobDir: string): Promise<JobInput> {
	const raw = await readFile(join(jobDir, "input.json"), "utf8");
	return JobInputSchema.parse(JSON.parse(raw));
}

class JobDirRefused extends Error {}

async function realpathOrLexical(path: string): Promise<string> {
	try {
		return await realpath(path);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return path;
		throw error;
	}
}

async function assertOutsideCheckouts(
	jobDir: string,
	trustedRoot: string,
): Promise<void> {
	const real = await realpath(jobDir);
	const realRoot = await realpath(trustedRoot);
	for (const forbidden of ["wt", "git"]) {
		const area = join(realRoot, forbidden);
		const rel = relative(await realpathOrLexical(area), real);
		const escapes =
			rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
		if (!escapes) {
			throw new JobDirRefused(
				`job dir ${jobDir} is inside the checkout area ${forbidden}/`,
			);
		}
	}
}

async function cacheContextFor(input: JobInput): Promise<CacheContext> {
	const { home, root, path } = input.toolEnv;
	const env = buildEnv({ home, root, extra: { PATH: path } });
	const gitconfig = env.GIT_CONFIG_GLOBAL;
	if (!gitconfig) throw new Error("buildEnv did not set GIT_CONFIG_GLOBAL");
	await mkdir(dirname(gitconfig), { recursive: true });
	await writeFile(gitconfig, botGitconfig(), { mode: 0o600 });
	return {
		layout: layoutFor(root),
		env,
		repoId: input.repo.id,
		url: input.repo.url,
		defaultBranch: input.repo.defaultBranch,
	};
}

const asText = (title: string, body: string): string =>
	`**${title}**\n\n${body}`.slice(0, MAX_FINDING_TEXT);

type ReviewedResult = Extract<AgentStageResult, { kind: "reviewed" }>;

const agentName = (name: string | undefined): string =>
	name !== undefined && AGENT_NAME.test(name) ? name : "reviewer";

function toFindingsFile(stage: ReviewedResult): FindingsFile {
	const candidates = [
		...stage.generalFindings.map((f) => ({
			path: null,
			line: null,
			severity: f.severity,
			text: asText(f.title, f.body),
			agent: "reviewer",
			...(f.advisory && { advisory: true }),
		})),
		...stage.inlineFindings.map((f) => ({
			path: f.path,
			line: f.line,
			severity: f.severity,
			text: asText(f.title, f.body),
			agent: agentName(f.skills[0]),
		})),
	];
	const findings = candidates.flatMap((candidate) => {
		const parsed = FindingSchema.safeParse(candidate);
		return parsed.success ? [parsed.data] : [];
	});
	return FindingsFileSchema.parse({
		findings,
		run: {
			model: stage.model,
			droppedFindings: candidates.length - findings.length,
			agents: stage.agentRecords.map((r) => ({
				skill: r.skill,
				attempt: r.attempt,
				status: r.status,
				durationMs: r.durationMs,
				inputTokens: r.inputTokens,
				outputTokens: r.outputTokens,
			})),
			usageByModel: stage.usageByModel,
		},
	});
}

function requireReview(result: AgentStageResult): ReviewedResult {
	if (result.kind !== "reviewed") {
		throw new Error(`agent stage ended with ${result.kind}, not a review`);
	}
	return result;
}

async function runJob(
	input: JobInput,
	runStage: typeof runReviewAgents,
): Promise<FindingsFile> {
	setPriceTable(input.stage.pricing);
	seedPlaceholderKeys(process.env);
	const ctx = await cacheContextFor(input);
	const toolSessions: ToolSession[] = [];
	const context = rebuildAgentStageContext(input.stage, {
		toolSessions,
		openTools: (files, signal) => openToolsForPr(ctx, input.pr, files, signal),
	});
	try {
		return toFindingsFile(requireReview(await runStage(context)));
	} finally {
		await Promise.all(
			toolSessions.map((session) =>
				session.dispose().catch((error: unknown) => {
					console.error(
						"reviewer tool session cleanup failed",
						redact(describe(error)),
					);
				}),
			),
		);
	}
}

const describe = (error: unknown): string =>
	error instanceof Error ? (error.stack ?? error.message) : String(error);

function publicMessage(error: unknown): string {
	if (error instanceof ZodError) {
		return "job input or output did not match the protocol";
	}
	if (error instanceof GitError) return "git operation failed";
	return redact(error instanceof Error ? error.message : String(error));
}

/**
 * Runs one review job. Reads `input.json` from `jobDir`, runs only the agent
 * stage with tools bound to a checkout of the PR, and writes `findings.json`
 * then `status.json`, each by atomic rename, into `jobDir`. `jobDir` must sit
 * outside the checkout area (`<root>/wt`, `<root>/git`, symlinks resolved), where `trustedRoot` comes from the caller and must match the root input.json names so
 * the PR cannot plant either file; otherwise main throws before writing. Any failure is
 * written to `status.json` as `failed` and then rethrown. The job holds no
 * GitHub client and posts nothing.
 */
export async function main(
	jobDir: string,
	trustedRoot: string,
	deps: JobDeps = {},
): Promise<void> {
	const startedAt = new Date().toISOString();
	const status = (state: JobStatus["state"], error?: string): JobStatus => ({
		state,
		startedAt,
		updatedAt: new Date().toISOString(),
		...(error !== undefined && { error }),
	});
	await assertOutsideCheckouts(jobDir, trustedRoot);
	try {
		const input = await readInput(jobDir);
		if (resolve(input.toolEnv.root) !== resolve(trustedRoot)) {
			throw new JobDirRefused(
				"input.json names a different root than the caller",
			);
		}
		await writeAtomic(jobDir, "status.json", status("running"));
		await rm(join(jobDir, "findings.json"), { force: true });
		const findings = await runJob(input, deps.runStage ?? runReviewAgents);
		await writeAtomic(jobDir, "findings.json", findings);
		await writeAtomic(jobDir, "status.json", status("done"));
	} catch (error) {
		if (error instanceof JobDirRefused) throw error;
		console.error("job failed", redact(describe(error)));
		await rm(join(jobDir, "findings.json"), { force: true }).catch(
			(removeError: unknown) => {
				console.error(
					"could not remove findings.json",
					redact(describe(removeError)),
				);
			},
		);
		await writeAtomic(
			jobDir,
			"status.json",
			status("failed", publicMessage(error).slice(0, MAX_ERROR_CHARS)),
		).catch((writeError: unknown) => {
			console.error(
				"could not record the failed job status",
				redact(describe(writeError)),
			);
		});
		throw error;
	}
}
