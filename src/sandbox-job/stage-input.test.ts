import { describe, expect, it } from "vitest";
import type { AgentStageContext, PullFile } from "../review.js";
import { buildPullFile, SIMPLE_PATCH } from "../testing.js";
import {
	type AgentStageSource,
	rebuildAgentStageContext,
	toAgentStageInput,
} from "./stage-input.js";

const files: PullFile[] = [buildPullFile("src/a.ts", SIMPLE_PATCH)];

const source: AgentStageSource = {
	owner: "o",
	repo: "r",
	pullNumber: 7,
	headSha: "abc123",
	title: "t",
	body: null,
	additions: 1,
	deletions: 0,
	changedFiles: 1,
	labels: ["x"],
	commentPrefix: "ai-review",
	extraInstructions: "",
	force: false,
	reviewer: "claude",
	feedbackEnabled: true,
	agentConcurrency: 2,
	agentBudgetMs: 1000,
	tier2Enabled: false,
	requestStartedAtMs: 1_700_000_000_000,
	diffBudgetChars: undefined,
	repoOverrides: {
		reviewerDisabled: false,
		disabledSkills: new Set(["a.md"]),
		repoDisabledSkills: new Set(["b.md"]),
		extraSensitivePatterns: [],
		minSeverity: "P2",
		ignoredKeys: [],
		repoMinSeverity: undefined,
		command: undefined,
	},
	files,
	scopedFiles: files,
	fileListComplete: true,
	priorBotReviews: ["prior"],
	priorOwnReview: null,
	hasOwnReview: false,
	needsFreshApprove: false,
	standingVerdict: undefined,
	customPrompt: "focus",
	selection: { provider: "anthropic", model: "m", effort: "high" },
	routedTier: "normal",
	summarySelection: { provider: "anthropic", model: "s" },
	state: null,
	priorPending: [],
	scheduledPending: [],
	pendingOnly: false,
	skipVerdict: "COMMENT",
	incrementalPass: false,
	scope: "scope: full (first review)",
	priorSha: "",
	reviewCountBase: 0,
	survivingPrior: [],
	retiredPrior: [],
	resolvedKeys: new Set(["k1"]),
	resolvedNowIds: new Set(["i1"]),
	resolvedThisRound: [],
	ledgerSnapshot: { ledger: [], warm: true, reviewIds: [4] },
};

const withoutUndefined = (value: unknown): unknown => {
	if (Array.isArray(value)) return value.map(withoutUndefined);
	if (value === null || typeof value !== "object" || value instanceof Set) {
		return value;
	}
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, v]) => v !== undefined)
			.map(([k, v]) => [k, withoutUndefined(v)]),
	);
};

const pricing = {
	"anthropic/m": { input: 3, cachedInput: 0.3, output: 15 },
};

describe("AgentStageInput", () => {
	it("round-trips through JSON", () => {
		const wire = JSON.parse(
			JSON.stringify(toAgentStageInput(source, pricing)),
		) as ReturnType<typeof toAgentStageInput>;
		const toolSessions: AgentStageContext["toolSessions"] = [];

		const rebuilt = rebuildAgentStageContext(wire, { toolSessions });

		expect(rebuilt).toStrictEqual({
			...(withoutUndefined(source) as object),
			toolSessions,
		});
		expect(rebuilt.body).toBeNull();
		expect(rebuilt).not.toHaveProperty("standingVerdict");
		expect(rebuilt.resolvedKeys).toBeInstanceOf(Set);
		expect(rebuilt.repoOverrides?.disabledSkills).toBeInstanceOf(Set);
		expect(wire.pricing).toEqual(pricing);
	});

	it("never carries auth or tool callbacks", () => {
		const wire = toAgentStageInput(source, pricing);

		expect(Object.keys(wire)).not.toContain("auth");
		expect(Object.keys(wire)).not.toContain("openTools");
		expect(Object.keys(wire)).not.toContain("toolSessions");
	});

	it("drops every live field even when a full runtime context is passed", () => {
		const live = {
			...source,
			auth: {
				mode: "api-key",
				provider: "anthropic",
				apiKey: "sk-secret-1234567890",
			},
			openTools: async () => null,
			toolSessions: [
				{ env: { marker: "session-env" }, dispose: async () => {} },
			],
			octokit: { token: "gh-secret-token" },
			getKv: () => ({ token: "kv-secret-token" }),
			recordDiscards: async () => {},
			repoNote: "note",
		};

		const json = JSON.stringify(toAgentStageInput(live, pricing));

		for (const leaked of [
			"sk-secret",
			"gh-secret",
			"kv-secret",
			"session-env",
			"auth",
			"toolSessions",
			"octokit",
			"repoNote",
		]) {
			expect(json).not.toContain(leaked);
		}
	});

	it("binds the tool opener the job supplies", async () => {
		const openTools = async () => null;
		const rebuilt = rebuildAgentStageContext(
			toAgentStageInput(source, pricing),
			{ toolSessions: [], openTools },
		);

		expect(rebuilt.openTools).toBe(openTools);
	});
});
