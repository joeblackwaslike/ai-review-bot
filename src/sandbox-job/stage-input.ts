import { z } from "zod";
import type { PriceTable } from "../pricing.js";
import { PROVIDER_NAMES } from "../providers/names.js";
import type { RepoOverrides } from "../repo-config/merge.js";
import type { AgentStageContext, ScopeNote } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";

/** What the orchestrator knows when it builds the stage: every
 * `AgentStageContext` field that is data, with the live ones left out. */
export type AgentStageSource = Omit<
	AgentStageContext,
	"auth" | "openTools" | "toolSessions"
>;

type LiveField =
	| "auth"
	| "openTools"
	| "toolSessions"
	| "octokit"
	| "getKv"
	| "recordDiscards"
	| "repoNote";

type WireRepoOverrides = Omit<
	RepoOverrides,
	"disabledSkills" | "repoDisabledSkills"
> & { disabledSkills: string[]; repoDisabledSkills: string[] };

/** The JSON-only form of `AgentStageContext` that crosses into the sandbox.
 * Sets become arrays; `auth`, the tool opener and tool sessions are omitted
 * because the job supplies its own. `pricing` is the orchestrator's trusted
 * price snapshot, since the job has no price feed. */
export type AgentStageInput = Omit<
	AgentStageSource,
	"resolvedKeys" | "resolvedNowIds" | "repoOverrides"
> & {
	resolvedKeys: string[];
	resolvedNowIds: string[];
	repoOverrides?: WireRepoOverrides | undefined;
	pricing: PriceTable;
};

/** Converts a stage source to its wire form. Credentials, callbacks and live clients are dropped by name, so passing a full runtime context cannot leak them. */
export function toAgentStageInput(
	source: AgentStageSource,
	pricing: PriceTable,
): AgentStageInput {
	const {
		resolvedKeys,
		resolvedNowIds,
		repoOverrides,
		auth: _auth,
		openTools: _openTools,
		toolSessions: _toolSessions,
		octokit: _octokit,
		getKv: _getKv,
		recordDiscards: _recordDiscards,
		repoNote: _repoNote,
		...rest
	}: AgentStageSource & Partial<Record<LiveField, unknown>> = source;
	return {
		...rest,
		resolvedKeys: [...resolvedKeys],
		resolvedNowIds: [...resolvedNowIds],
		...(repoOverrides && {
			repoOverrides: {
				...repoOverrides,
				disabledSkills: [...repoOverrides.disabledSkills],
				repoDisabledSkills: [...repoOverrides.repoDisabledSkills],
			},
		}),
		pricing,
	};
}

/** What only the job can supply: where to collect tool sessions and how to open them. */
export interface StageBindings {
	toolSessions: ToolSession[];
	openTools?: AgentStageContext["openTools"];
}

/** Rebuilds a runnable stage context from its wire form. */
export function rebuildAgentStageContext(
	input: AgentStageInput,
	bindings: StageBindings,
): AgentStageContext {
	const { pricing: _pricing, repoOverrides, ...rest } = input;
	return {
		...rest,
		resolvedKeys: new Set(input.resolvedKeys),
		resolvedNowIds: new Set(input.resolvedNowIds),
		...(repoOverrides && {
			repoOverrides: {
				...repoOverrides,
				disabledSkills: new Set(repoOverrides.disabledSkills),
				repoDisabledSkills: new Set(repoOverrides.repoDisabledSkills),
			},
		}),
		toolSessions: bindings.toolSessions,
		...(bindings.openTools && { openTools: bindings.openTools }),
	};
}

const TIERS = ["trivial", "normal", "complex", "deep"] as const;
const MIN_SEVERITIES = ["P3", "P2", "P1"] as const;
const EVENTS = ["COMMENT", "REQUEST_CHANGES", "APPROVE"] as const;
const SCOPE_NOTE =
	/^scope: (?:delta from [^\n]+ \(github\)|full \((?:first review|forced|triage|compare failed|compare truncated|baseline incomplete|same head)\))$/;

const text = z.string();
const num = z.number();
const strings = z.array(z.string());

const PullFileSchema = z.object({
	filename: text,
	status: text,
	patch: text.optional(),
	additions: num.optional(),
	deletions: num.optional(),
	previous_filename: text.optional(),
});

const SelectionSchema = z.object({
	provider: z.enum(PROVIDER_NAMES),
	model: text,
	effort: z.enum(["none", "low", "medium", "high", "xhigh", "max"]).optional(),
});

const PersistedFindingSchema = z.object({
	id: text,
	path: text.nullable(),
	line: num.nullable(),
	title: text,
	severity: text,
	status: z.enum(["open", "resolved"]),
});

const ReviewStateSchema = z.object({
	lastReviewedSha: text,
	event: z.enum(EVENTS),
	findings: z.array(PersistedFindingSchema),
	reviewedAt: text,
	reviewCount: num.optional(),
	incompleteSkills: strings.optional(),
});

const LedgerEntrySchema = z.object({
	id: text,
	round: num,
	path: text.nullable(),
	line: num.nullable(),
	severity: text,
	title: text,
	body: text.nullable().optional(),
	action: text.optional(),
	fp: text.optional(),
	sfp: text.optional(),
	advisory: z.literal(true).optional(),
	reactions: z.array(z.enum(["up", "down", "confused"])).optional(),
	status: z.enum([
		"open",
		"fixed",
		"rejected",
		"deferred",
		"acknowledged",
		"resolved",
	]),
	decidedBy: z.enum(["author", "reviewer"]).nullable(),
	reason: text.nullable(),
	evidence: strings,
	bare: z.literal(true).optional(),
	threadResolved: z.literal(true).optional(),
});

const LoadedLedgerSchema = z.object({
	ledger: z.array(LedgerEntrySchema),
	warm: z.boolean(),
	reviewIds: z.array(num),
});

export const ReviewRulesSchema = z.object({
	files: z
		.array(
			z.object({
				path: text.max(300),
				dir: text.max(300),
				text: text.max(32_000),
				truncated: z.boolean(),
			}),
		)
		.max(21),
	notes: z.array(text.max(300)).max(30),
});

const WireRepoOverridesSchema = z.object({
	reviewerDisabled: z.boolean(),
	runOn: z.array(z.enum(TIERS)).optional(),
	disabledSkills: strings,
	repoDisabledSkills: strings,
	extraSensitivePatterns: strings,
	minSeverity: z.enum(MIN_SEVERITIES),
	repoMinSeverity: z.enum(MIN_SEVERITIES).optional(),
	ignoredKeys: strings,
	ignorePaths: z.array(text.max(100)).max(50),
	ignorePathsRejected: z.number().int().nonnegative().optional(),
	customPrompt: text.optional(),
	command: text.optional(),
	reviewRules: ReviewRulesSchema.optional(),
});

const PriceSchema = z.object({
	input: num,
	cachedInput: num,
	output: num,
	tiers: z
		.array(
			z.object({
				minPromptTokens: num,
				input: num,
				cachedInput: num,
				output: num,
			}),
		)
		.optional(),
});

/** Validates the wire form of the stage. Typed against `AgentStageInput`, so a field added to the type without a schema entry fails to compile. */
export const AgentStageInputSchema = z.object({
	owner: text,
	repo: text,
	pullNumber: num,
	headSha: text,
	title: text,
	body: text.nullable(),
	additions: num,
	deletions: num,
	changedFiles: num,
	labels: strings,
	commentPrefix: text,
	extraInstructions: text,
	force: z.boolean(),
	reviewer: text,
	feedbackEnabled: z.boolean(),
	agentConcurrency: num,
	agentBudgetMs: num,
	requestStartedAtMs: num.optional(),
	diffBudgetChars: num.optional(),
	tier2Enabled: z.boolean(),
	repoOverrides: WireRepoOverridesSchema.optional(),
	files: z.array(PullFileSchema),
	scopedFiles: z.array(PullFileSchema),
	fileListComplete: z.boolean(),
	priorBotReviews: strings,
	priorOwnReview: text.nullable(),
	hasOwnReview: z.boolean(),
	needsFreshApprove: z.boolean(),
	standingVerdict: text.optional(),
	customPrompt: text,
	selection: SelectionSchema,
	routedTier: z.enum(TIERS),
	summarySelection: SelectionSchema,
	state: ReviewStateSchema.nullable(),
	priorPending: strings,
	scheduledPending: strings,
	pendingOnly: z.boolean(),
	skipVerdict: z.enum(EVENTS),
	incrementalPass: z.boolean(),
	scope: text.refine((value): value is ScopeNote => SCOPE_NOTE.test(value)),
	priorSha: text,
	reviewCountBase: num,
	survivingPrior: z.array(PersistedFindingSchema),
	retiredPrior: z.array(PersistedFindingSchema),
	resolvedKeys: strings,
	resolvedNowIds: strings,
	resolvedThisRound: z.array(PersistedFindingSchema),
	ledgerSnapshot: LoadedLedgerSchema.nullable(),
	pricing: z.record(text, PriceSchema),
}) satisfies z.ZodType<AgentStageInput>;
