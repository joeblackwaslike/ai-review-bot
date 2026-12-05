import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getConfigTree } from "./config/load.js";
import {
	type AgentStageContext,
	buildReview,
	type RenderInput,
	type ReviewDecision,
	type ReviewedStage,
	renderDecision,
	runReviewAgents,
	TIER1_SKILLS,
} from "./review.js";
import { resolveReviewerRole } from "./roles.js";
import { routeReviewerModel } from "./router.js";
import {
	buildGenerateObjectResponse,
	buildInlineComment,
	buildModelReview,
	buildPullFile,
	reviewsResponse,
	SIMPLE_PATCH,
} from "./testing.js";

const mockGenerateObject = vi.hoisted(() => vi.fn());

vi.mock("ai", async (importOriginal) => ({
	...(await importOriginal<typeof import("ai")>()),
	generateObject: mockGenerateObject,
}));

vi.mock("./models.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./models.js")>()),
	createAIModel: vi.fn().mockReturnValue("mocked-model"),
}));

vi.mock("./config/load.js", async (importOriginal) => {
	const real = await importOriginal<typeof import("./config/load.js")>();
	return {
		...real,
		getConfigTree: () => {
			const tree = real.getConfigTree();
			return {
				...tree,
				review: {
					...tree.review,
					minSeverity: "P3" as const,
					disabledSkills: [],
				},
			};
		},
	};
});

vi.mock("./config.js", () => ({
	getConfig: () => ({
		appId: "1",
		privateKey: "pem",
		webhookSecret: "secret",
		reviewEnabled: true,
		reviewCommentPrefix: "ai-review-bot",
		reviewCommand: "/ai-review",
	}),
}));

const baseContext = {
	owner: "joeblackwaslike",
	repo: "ai-review-bot",
	pullNumber: 1,
	headSha: "1234567890abcdef",
	title: "Test PR",
	body: "Example",
	additions: 1,
	deletions: 0,
	changedFiles: 1,
	labels: [],
	commentPrefix: "ai-review-bot",
	extraInstructions: "",
	force: false,
	reviewer: "claude" as const,
	feedbackEnabled: false,
	agentConcurrency: 1,
	agentBudgetMs: 600_000,
	tier2Enabled: false,
};

function octokit() {
	return {
		request: vi.fn().mockImplementation((route: string) => {
			if (route.includes("/check-runs")) return { data: { check_runs: [] } };
			return reviewsResponse([]);
		}),
		paginate: vi
			.fn()
			.mockImplementation(async (route: string) =>
				route.endsWith("/reviews")
					? []
					: [buildPullFile("src/review.ts", SIMPLE_PATCH)],
			),
	};
}

function plain(decision: ReviewDecision | null) {
	if (!decision) return null;
	return JSON.parse(
		JSON.stringify(decision, (_key, value) =>
			value instanceof Map
				? { map: [...value.entries()].map(([k, v]) => [k, v]) }
				: value instanceof Set
					? { set: [...value] }
					: value,
		),
	);
}

const finding = {
	title: "Missing test coverage",
	body: "This behavior change should be covered by a regression test.",
	severity: "P1" as const,
	category: "style" as const,
	confidence: 0.8,
	evidence: "See diff.",
	suppressible: true,
};

describe("buildReview replay (recorded against the pre-seam implementation)", () => {
	beforeEach(() => {
		mockGenerateObject.mockReset();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("REQUEST_CHANGES with a general finding and one anchored inline comment", async () => {
		const agent = buildGenerateObjectResponse(
			buildModelReview({
				event: "REQUEST_CHANGES",
				general_findings: [finding],
				inline_comments: [
					buildInlineComment({
						title: "Bad anchor",
						path: "src/review.ts",
						line: 99,
					}),
					buildInlineComment({
						title: "Valid anchor",
						body: "This is correctly anchored.",
						path: "src/review.ts",
						line: 2,
					}),
				],
			}),
		);
		mockGenerateObject
			.mockResolvedValueOnce(agent)
			.mockResolvedValueOnce(agent)
			.mockResolvedValueOnce(agent)
			.mockResolvedValueOnce(agent)
			.mockResolvedValueOnce(agent)
			.mockResolvedValueOnce({
				object: { summary: "Two issues found." },
				usage: { inputTokens: 50, outputTokens: 20 },
			});

		const decision = await buildReview({ octokit: octokit(), ...baseContext });

		expect(plain(decision)).toMatchSnapshot();
	});

	it("COMMENT with a non-blocking general finding", async () => {
		const agent = buildGenerateObjectResponse(
			buildModelReview({
				event: "COMMENT",
				general_findings: [{ ...finding, severity: "P3" }],
				inline_comments: [],
			}),
		);
		mockGenerateObject.mockResolvedValue(agent);

		const decision = await buildReview({ octokit: octokit(), ...baseContext });

		expect(plain(decision)).toMatchSnapshot();
	});

	it("APPROVE when every agent finds nothing", async () => {
		mockGenerateObject.mockResolvedValue(
			buildGenerateObjectResponse(buildModelReview()),
		);

		const decision = await buildReview({ octokit: octokit(), ...baseContext });

		expect(plain(decision)).toMatchSnapshot();
	});
});

function stageContext(): AgentStageContext {
	const files = [buildPullFile("src/review.ts", SIMPLE_PATCH)];
	const { selection, tier } = routeReviewerModel(
		{
			additions: baseContext.additions,
			deletions: baseContext.deletions,
			filePaths: files.map((f) => f.filename),
			labels: [],
		},
		"claude",
	);
	const {
		owner,
		repo,
		pullNumber,
		headSha,
		title,
		body,
		additions,
		deletions,
		changedFiles,
		labels,
		commentPrefix,
		extraInstructions,
		force,
		reviewer,
		feedbackEnabled,
		agentConcurrency,
		agentBudgetMs,
		tier2Enabled,
	} = baseContext;
	return {
		owner,
		repo,
		pullNumber,
		headSha,
		title,
		body,
		additions,
		deletions,
		changedFiles,
		labels,
		commentPrefix,
		extraInstructions,
		force,
		reviewer,
		feedbackEnabled,
		agentConcurrency,
		agentBudgetMs,
		tier2Enabled,
		files,
		scopedFiles: files,
		fileListComplete: true,
		priorBotReviews: [],
		priorOwnReview: null,
		hasOwnReview: false,
		needsFreshApprove: false,
		standingVerdict: undefined,
		customPrompt: "Focus on correctness.",
		selection,
		routedTier: tier,
		summarySelection: resolveReviewerRole(
			getConfigTree(),
			"claude",
			"summary",
			selection,
		),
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
		resolvedKeys: new Set(),
		resolvedNowIds: new Set(),
		resolvedThisRound: [],
		ledgerSnapshot: null,
		discards: [],
		toolSessions: [],
	};
}

const noChecks: RenderInput["outstandingChecks"] = {
	checks: [],
	fetchFailed: false,
};

function deepFreeze<T>(value: T): T {
	if (value && typeof value === "object" && !Object.isFrozen(value)) {
		Object.freeze(value);
		const children =
			value instanceof Map
				? [...value.values()]
				: value instanceof Set
					? [...value]
					: Object.values(value);
		for (const child of children) deepFreeze(child);
	}
	return value;
}

function renderInput(stage: ReviewedStage): RenderInput {
	return {
		stage,
		commentPrefix: baseContext.commentPrefix,
		headSha: baseContext.headSha,
		reviewer: baseContext.reviewer,
		feedbackEnabled: false,
		outstandingChecks: noChecks,
	};
}

describe("runReviewAgents", () => {
	beforeEach(() => {
		mockGenerateObject.mockReset();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("runs on plain data with no octokit and no KV on the context", async () => {
		const context = stageContext();
		expect("octokit" in context).toBe(false);
		expect("getKv" in context).toBe(false);
		expect("recordDiscards" in context).toBe(false);
		// @ts-expect-error the stage context has no GitHub client
		context.octokit;
		// @ts-expect-error the stage context has no KV accessor
		context.getKv;
		mockGenerateObject.mockResolvedValue(
			buildGenerateObjectResponse(
				buildModelReview({
					event: "REQUEST_CHANGES",
					general_findings: [finding],
					inline_comments: [
						buildInlineComment({
							title: "Valid anchor",
							path: "src/review.ts",
							line: 2,
						}),
					],
				}),
			),
		);

		const result = await runReviewAgents(context);

		expect(result.kind).toBe("reviewed");
		if (result.kind !== "reviewed") return;
		expect(result.agentsRan).toHaveLength(5);
		expect(result.agentsSucceeded).toHaveLength(5);
		expect(result.pending).toEqual([]);
		expect(result.findings).toContainEqual(
			expect.objectContaining({
				path: "src/review.ts",
				line: 2,
				severity: "P2",
				text: expect.stringContaining("Valid anchor"),
				agent: expect.stringMatching(/\.md$/),
			}),
		);
	});

	it("returns a skip instead of touching GitHub when every skill is disabled", async () => {
		const context = stageContext();
		const result = await runReviewAgents({
			...context,
			repoOverrides: {
				reviewerDisabled: false,
				disabledSkills: new Set(
					TIER1_SKILLS.map((s) =>
						(s.split("/").pop() ?? s).replace(/\.md$/, ""),
					),
				),
				repoDisabledSkills: new Set(),
				extraSensitivePatterns: [],
				minSeverity: "P3",
				ignoredKeys: [],
			},
		});

		expect(result).toEqual({ kind: "skip", verdict: null });
		expect(mockGenerateObject).not.toHaveBeenCalled();
	});
});

describe("renderDecision", () => {
	beforeEach(() => {
		mockGenerateObject.mockReset();
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(new Date("2026-12-04T00:00:00Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	const stageFor = async (review: ReturnType<typeof buildModelReview>) => {
		mockGenerateObject.mockResolvedValue(buildGenerateObjectResponse(review));
		const result = await runReviewAgents(stageContext());
		if (result.kind !== "reviewed")
			throw new Error(`unexpected ${result.kind}`);
		return result;
	};

	it.each([
		[
			"REQUEST_CHANGES",
			buildModelReview({
				event: "REQUEST_CHANGES",
				general_findings: [finding],
				inline_comments: [],
			}),
		],
		[
			"COMMENT",
			buildModelReview({
				event: "COMMENT",
				general_findings: [{ ...finding, severity: "P3" }],
				inline_comments: [],
			}),
		],
		["APPROVE", buildModelReview()],
	] as const)("is pure and deterministic for the %s path", async (event, review) => {
		const stage = deepFreeze(await stageFor(review));
		const input = deepFreeze(renderInput(stage));

		const first = renderDecision(input);
		const second = renderDecision(input);

		expect(first.event).toBe(event);
		expect(second).toEqual(first);
		expect(plain(first)).toMatchSnapshot();
	});
});
