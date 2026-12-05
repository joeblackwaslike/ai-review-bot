import { z } from "zod";
import { SEVERITY_LEVELS } from "../review.js";
import { AgentStageInputSchema } from "./stage-input.js";

const RUN_ID = /^[A-Za-z0-9._-]{1,128}$/;
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const AGENT_NAME = /^[\w. -]{1,100}$/;
const MAX_ANY_TEXT = 100_000;
const count = z.number().int().nonnegative();

export const JobInputSchema = z.object({
	version: z.literal(1),
	runId: z
		.string()
		.regex(RUN_ID)
		.refine((id) => id !== "." && id !== ".."),
	pr: z.object({
		number: z.number().int().positive(),
		headSha: z.string().regex(SHA),
		baseSha: z.string().regex(SHA),
		trusted: z.literal(true),
	}),
	repo: z.object({
		id: z.number().int().positive(),
		url: z
			.string()
			.url()
			.max(2048)
			.refine((value) => {
				try {
					const { username, password } = new URL(value);
					return username === "" && password === "";
				} catch {
					return false;
				}
			}, "repo url must be well formed and carry no credentials"),
		defaultBranch: z.string().min(1).max(255),
	}),
	toolEnv: z.object({
		home: z.string().min(1).max(4096),
		root: z.string().min(1).max(4096),
		path: z.string().min(1).max(8192),
	}),
	budgets: z.object({ jobMs: z.number().int().positive() }),
	stage: AgentStageInputSchema,
});

/** What the orchestrator writes to `input.json`. It is trusted: the job never reads it from the PR. */
export type JobInput = z.infer<typeof JobInputSchema>;

const TokenUsageSchema = z.object({
	promptTokens: count,
	cachedPromptTokens: count.optional(),
	completionTokens: count,
});

export const FindingSchema = z.object({
	path: z.string().max(4096).nullable(),
	line: z.number().int().positive().nullable(),
	severity: z.enum(SEVERITY_LEVELS),
	text: z.string().max(MAX_ANY_TEXT),
	agent: z.string().regex(AGENT_NAME),
	advisory: z.literal(true).optional(),
});

/** One finding from the sandbox. Its text is hostile until `validateFindings` has accepted it. */
export type Finding = z.infer<typeof FindingSchema>;

const AgentRunFactSchema = z.object({
	skill: z.string().max(200),
	attempt: z.union([z.literal(1), z.literal(2)]),
	status: z.enum(["ok", "error", "rate_limited", "quota_exhausted", "skipped"]),
	durationMs: count.optional(),
	inputTokens: count.optional(),
	outputTokens: count.optional(),
});

export const FindingsFileSchema = z.object({
	findings: z.array(FindingSchema).max(10_000),
	run: z.object({
		model: z.string().max(500),
		droppedFindings: count.optional(),
		agents: z.array(AgentRunFactSchema).max(200),
		usageByModel: z.record(
			z.string().max(500),
			z.array(TokenUsageSchema).max(2000),
		),
	}),
});

/** What the job writes to `findings.json`. Unknown fields, such as a review event, are dropped by parsing. */
export type FindingsFile = z.infer<typeof FindingsFileSchema>;

export const JobStatusSchema = z.object({
	state: z.enum(["running", "done", "failed"]),
	startedAt: z.string().datetime(),
	updatedAt: z.string().datetime(),
	error: z.string().max(2000).optional(),
});

/** What the job writes to `status.json`. */
export type JobStatus = z.infer<typeof JobStatusSchema>;
