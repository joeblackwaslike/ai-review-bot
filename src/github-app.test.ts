import assert from "node:assert/strict";
import { sql } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Discard } from "./discards.js";
import { createUpstashKv } from "./feedback/kv.js";
import { persistPostedComments } from "./feedback/persist.js";
import {
	getReviewerGitHubApp,
	maybeSubmitReview,
	REVIEW_CLAIM_TTL_SECONDS,
	runScheduledReview,
	selectReviewDelayMs,
	submitReviewDecision,
} from "./github-app.js";
import { getDb } from "./improve/db/client.js";
import { createTestDb } from "./improve/db/testing.js";
import { quotaCommentMarker, rateLimitCommentMarker } from "./notify.js";
import { buildReview } from "./review.js";
import { ReviewTimeBudgetError } from "./review-deadline.js";
import { legacyProviderOf } from "./reviewer-id.js";
import type { ReviewRunMessage } from "./scheduler.js";
import { buildPullRequestPayload } from "./testing.js";

const DEFAULT_METADATA = {
	model: "claude-sonnet-5",
	tier1Count: 5,
	tier2Skills: [] as string[],
	generalFindings: 0,
	inlineComments: 0,
	cost: 0.001234,
};

const mockBuildReview = vi.hoisted(() => vi.fn());
const deploymentDisabledSkills = vi.hoisted(() => ({ value: [] as string[] }));
const mockFetchRepoConfig = vi.hoisted(() =>
	vi.fn(async (): Promise<{ config?: unknown; note?: string }> => ({})),
);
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
					disabledSkills: deploymentDisabledSkills.value,
				},
			};
		},
	};
});
const mockResolveHead = vi.hoisted(() =>
	vi.fn(async () => ({ branch: "main", sha: "a".repeat(40) })),
);
vi.mock("./repo-config/fetch.js", () => ({
	fetchRepoConfig: mockFetchRepoConfig,
	resolveDefaultBranchHead: mockResolveHead,
}));
const mockFetchReviewRules = vi.hoisted(() =>
	vi.fn(
		async (): Promise<{ files: unknown[]; notes: string[] }> => ({
			files: [],
			notes: [],
		}),
	),
);
vi.mock("./repo-config/review-rules.js", () => ({
	fetchReviewRules: mockFetchReviewRules,
}));

vi.mock("./config.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("./config.js")>()),
	getConfig: () => ({
		appId: "1",
		privateKey: "pem",
		webhookSecret: "secret",
		reviewEnabled: true,
		reviewCommentPrefix: "ai-review-bot",
		reviewCommand: "/ai-review",
		reviewer: "claude",
		agentConcurrency: 1,
		agentBudgetMs: 600_000,
		tier2Enabled: false,
	}),
}));

vi.mock("./review.js", () => ({
	buildReview: mockBuildReview,
}));

const sandboxMocks = vi.hoisted(() => ({
	enabled: vi.fn(() => false),
	buildDeps: vi.fn(),
	run: vi.fn(),
}));
vi.mock("./sandbox/enabled.js", () => ({
	sandboxEnabled: sandboxMocks.enabled,
}));
vi.mock("./sandbox/wiring.js", () => ({
	buildSandboxReviewDeps: sandboxMocks.buildDeps,
}));
vi.mock("./sandbox/run-sandbox-review.js", () => ({
	runSandboxReview: sandboxMocks.run,
}));

// The peer gate re-publishes a callback when it decides to wait; stubbing the
// scheduler keeps that observable without reaching QStash.
const mockScheduleReview = vi.hoisted(() =>
	vi.fn(async (): Promise<{ messageId: string } | null> => null),
);
vi.mock("./scheduler.js", () => ({
	scheduleReview: mockScheduleReview,
	reviewRunCallbackUrl: () => "https://example.test/api/github/review-run",
	verifyQStashSignature: vi.fn(async () => true),
}));

const mockCapturePostedReview = vi.hoisted(() => vi.fn());
vi.mock("./improve/capture.js", async (importActual) => ({
	...(await importActual<typeof import("./improve/capture.js")>()),
	capturePostedReview: mockCapturePostedReview,
}));
vi.mock("./improve/db/client.js", () => ({ getDb: vi.fn(() => ({})) }));

vi.mock("./feedback/persist.js", () => ({
	persistPostedComments: vi.fn(async () => 1),
}));

// One real fake KV (TTLs, scripts) backs the idempotency claim; only the outage switch is added.
const fakeKv = await vi.hoisted(async () => {
	const { createFakeKv } = await import("./feedback/kv.fake.js");
	return createFakeKv();
});
const kvStore = fakeKv._dump().strings;
const kvDown = vi.hoisted(() => ({ on: false }));
vi.mock("./feedback/kv.js", () => ({
	createUpstashKv: vi.fn(() => ({
		...fakeKv,
		setNx: async (key: string, value: string, ttlSeconds: number) => {
			if (kvDown.on) throw new Error("kv down");
			return fakeKv.setNx(key, value, ttlSeconds);
		},
		eval: async (script: string, keys: string[], args: string[]) => {
			if (kvDown.on) throw new Error("kv down");
			return fakeKv.eval(script, keys, args);
		},
	})),
}));

function buildMockApp(options: { paginate?: boolean } = {}) {
	const request = vi.fn().mockResolvedValue({ data: {} });
	const octokit = {
		request,
		...(options.paginate && { paginate: vi.fn(async () => []) }),
	};
	const app = {
		getInstallationOctokit: vi.fn().mockResolvedValue(octokit),
	} as never;
	return { app, octokit, request };
}

const pr = buildPullRequestPayload().pull_request;

const baseArgs = {
	installationId: 123,
	owner: "owner",
	repo: "repo",
	pullNumber: 1,
	pullRequest: pr,
	extraInstructions: "",
	force: false,
	config: {
		appId: "1",
		privateKey: "pem",
		webhookSecret: "secret",
		reviewEnabled: true,
		reviewDelayMs: 0,
		reviewResyncDelayMs: 0,
		reviewCommentPrefix: "ai-review-bot",
		reviewCommand: "/ai-review",
		reviewer: "claude",
		feedbackEnabled: false,
		improveEnabled: false,
		improveCarrierEnabled: false,
		agentConcurrency: 1,
		agentBudgetMs: 600_000,
		diffBudgetChars: 200_000,
		tier2Enabled: false,
	},
};

describe("maybeSubmitReview", () => {
	beforeEach(() => {
		kvStore.clear();
		fakeKv._dump().expiries.clear();
		kvDown.on = false;
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	describe("per-repo override file", () => {
		const reviewResult = {
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		};
		beforeEach(() => {
			mockFetchRepoConfig.mockReset().mockResolvedValue({});
			mockBuildReview.mockReset().mockResolvedValue(reviewResult);
		});

		it("maybeSubmitReview skips when the repo file disables the reviewer", async () => {
			mockFetchRepoConfig.mockResolvedValue({
				config: { version: 1, reviewers: { claude: { enabled: false } } },
			});
			const { app } = buildMockApp();

			const outcome = await maybeSubmitReview({ app, ...baseArgs });

			expect(outcome).toEqual({
				status: "skipped",
				reason: "disabled by the repository's .ai-review.yaml",
			});
			expect(mockBuildReview).not.toHaveBeenCalled();
			expect(kvStore.size).toBe(0);
		});

		it("passes openTools into buildReview only when the caller supplies it", async () => {
			const { app } = buildMockApp();
			const openTools = vi.fn(async () => null);

			await maybeSubmitReview({ app, ...baseArgs, openTools });
			expect(mockBuildReview.mock.calls[0]?.[0].openTools).toBe(openTools);

			mockBuildReview.mockClear();
			await maybeSubmitReview({ app, ...baseArgs, force: true });
			expect(mockBuildReview.mock.calls[0]?.[0]).not.toHaveProperty(
				"openTools",
			);
		});

		it("passes the repo overrides and note into buildReview", async () => {
			mockFetchRepoConfig.mockResolvedValue({
				config: {
					version: 1,
					review: { minSeverity: "P2" },
					reviewers: {
						claude: { skills: { "security-sast": { enabled: false } } },
					},
				},
				note: "a note",
			});
			const { app } = buildMockApp();

			await maybeSubmitReview({ app, ...baseArgs });

			const args = mockBuildReview.mock.calls[0]?.[0];
			expect(args.repoNote).toBe("a note");
			expect(args.repoOverrides.minSeverity).toBe("P2");
			expect([...args.repoOverrides.disabledSkills]).toEqual(["security-sast"]);
		});

		it("passes the repository REVIEW.md rules into buildReview", async () => {
			const rules = {
				files: [
					{ path: "REVIEW.md", dir: "", text: "Skip nits.", truncated: false },
				],
				notes: [],
			};
			mockFetchReviewRules.mockResolvedValueOnce(rules);
			const { app } = buildMockApp({ paginate: true });

			await maybeSubmitReview({ app, ...baseArgs });

			expect(
				mockBuildReview.mock.calls[0]?.[0].repoOverrides.reviewRules,
			).toEqual(rules);
			expect(mockFetchReviewRules).toHaveBeenCalledWith(
				expect.objectContaining({ owner: "owner", repo: "repo" }),
			);
		});

		it("passes the PR's changed paths to the rules fetch", async () => {
			const paginate = vi.fn(async () => [
				{ filename: "a/b.ts" },
				{ filename: "c.ts" },
			]);
			const octokit = {
				request: vi.fn().mockResolvedValue({ data: {} }),
				paginate,
			};
			const app = {
				getInstallationOctokit: vi.fn().mockResolvedValue(octokit),
			} as never;

			await maybeSubmitReview({ app, ...baseArgs });

			expect(mockFetchReviewRules).toHaveBeenCalledWith(
				expect.objectContaining({ changedPaths: ["a/b.ts", "c.ts"] }),
			);
		});

		it("falls back to the root REVIEW.md when the file list cannot be read", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			const octokit = {
				request: vi.fn().mockResolvedValue({ data: {} }),
				paginate: vi.fn(async () => {
					throw new Error("boom");
				}),
			};
			const app = {
				getInstallationOctokit: vi.fn().mockResolvedValue(octokit),
			} as never;

			await maybeSubmitReview({ app, ...baseArgs });

			expect(mockFetchReviewRules).toHaveBeenCalledWith(
				expect.objectContaining({ changedPaths: undefined }),
			);
			expect(mockBuildReview).toHaveBeenCalledTimes(1);
		});

		it("logs only the status when the repo config fetch fails", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			mockFetchRepoConfig.mockRejectedValueOnce(
				Object.assign(new Error("token ghs_secret"), { status: 500 }),
			);
			const { app } = buildMockApp();

			await maybeSubmitReview({ app, ...baseArgs });

			expect(JSON.stringify(warn.mock.calls)).not.toContain("ghs_secret");
			expect(warn).toHaveBeenCalledWith(
				"repo config fetch failed; using deployment config",
				{ owner: "owner", repo: "repo", status: 500 },
			);
		});

		it("resolves the default branch head once and hands it to both fetches", async () => {
			const first = { branch: "main", sha: "a".repeat(40) };
			mockResolveHead.mockClear();
			mockResolveHead
				.mockResolvedValueOnce(first)
				.mockResolvedValueOnce({ branch: "main", sha: "b".repeat(40) });
			const { app } = buildMockApp();

			await maybeSubmitReview({ app, ...baseArgs });

			expect(mockResolveHead).toHaveBeenCalledTimes(1);
			expect(mockFetchRepoConfig).toHaveBeenCalledWith(
				expect.objectContaining({ head: first }),
			);
			expect(mockFetchReviewRules).toHaveBeenCalledWith(
				expect.objectContaining({ head: first }),
			);
		});

		it("reports an unreadable rules fetch as a note and logs the status only", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			mockFetchReviewRules.mockRejectedValueOnce(
				Object.assign(new Error("token ghs_secret"), { status: 502 }),
			);
			const { app } = buildMockApp({ paginate: true });

			await maybeSubmitReview({ app, ...baseArgs });

			expect(
				mockBuildReview.mock.calls[0]?.[0].repoOverrides.reviewRules,
			).toEqual({ files: [], notes: ["REVIEW.md could not be read"] });
			expect(JSON.stringify(warn.mock.calls)).not.toContain("ghs_secret");
			expect(warn).toHaveBeenCalledWith(
				"review rules fetch failed; reviewing without them",
				{ owner: "owner", repo: "repo", status: 502 },
			);
		});

		it("notes that subdirectory files were not read when the file list fails", async () => {
			const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
			const octokit = {
				request: vi.fn().mockResolvedValue({ data: {} }),
				paginate: vi.fn(async () => {
					throw Object.assign(new Error("secret"), { status: 500 });
				}),
			};
			const app = {
				getInstallationOctokit: vi.fn().mockResolvedValue(octokit),
			} as never;

			await maybeSubmitReview({ app, ...baseArgs });

			expect(
				mockBuildReview.mock.calls[0]?.[0].repoOverrides.reviewRules.notes,
			).toEqual([
				"subdirectory REVIEW.md files were not read: changed file list unavailable",
			]);
			expect(JSON.stringify(warn.mock.calls)).not.toContain("secret");
		});

		it("passes deployment review.disabledSkills into buildReview as disabled, not as repo-sourced", async () => {
			deploymentDisabledSkills.value = ["comment-analyzer"];
			try {
				const { app } = buildMockApp();

				await maybeSubmitReview({ app, ...baseArgs });

				const args = mockBuildReview.mock.calls[0]?.[0];
				expect([...args.repoOverrides.disabledSkills]).toContain(
					"comment-analyzer",
				);
				expect([...args.repoOverrides.repoDisabledSkills]).toEqual([]);
			} finally {
				deploymentDisabledSkills.value = [];
			}
		});

		it("a repo-file fetch failure still posts the review", async () => {
			vi.spyOn(console, "warn").mockImplementation(() => {});
			mockFetchRepoConfig.mockRejectedValue(new Error("boom"));
			const { app, octokit } = buildMockApp();

			await maybeSubmitReview({ app, ...baseArgs });

			expect(mockBuildReview).toHaveBeenCalledTimes(1);
			expect(mockBuildReview.mock.calls[0]?.[0].repoOverrides.minSeverity).toBe(
				"P3",
			);
			const posts = octokit.request.mock.calls.filter(
				([route]) =>
					route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
			);
			expect(posts).toHaveLength(1);
		});
	});

	it("a throwing KV does not fail a review", async () => {
		kvDown.on = true;
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { app, octokit } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		await maybeSubmitReview({ app, ...baseArgs });

		expect(mockBuildReview).toHaveBeenCalledTimes(1);
		const reviewPosts = octokit.request.mock.calls.filter(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
		);
		expect(reviewPosts).toHaveLength(1);
		expect(console.error).toHaveBeenCalledWith(
			"idempotency claim failed — proceeding without lock",
			expect.any(Error),
		);
	});

	it("does not run a second review for the same commit (idempotency claim)", async () => {
		const { app, octokit } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		await maybeSubmitReview({ app, ...baseArgs });
		await maybeSubmitReview({ app, ...baseArgs });

		// The second invocation is blocked by the claim before the agents run.
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
		const reviewPosts = octokit.request.mock.calls.filter(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
		);
		expect(reviewPosts).toHaveLength(1);
	});

	it("releases the claim when no review is posted so a retry can run", async () => {
		const { app } = buildMockApp();
		// First pass skips (already reviewed) — claim must be released.
		mockBuildReview.mockReset().mockResolvedValue(null);
		await maybeSubmitReview({ app, ...baseArgs });

		// Second pass on the same commit should not be blocked by a stale claim.
		mockBuildReview.mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});
		await maybeSubmitReview({ app, ...baseArgs });

		expect(mockBuildReview).toHaveBeenCalledTimes(2);
	});

	it("blames the time budget, not the provider, when every agent was skipped for time", async () => {
		const { app, octokit } = buildMockApp();
		mockBuildReview
			.mockReset()
			.mockRejectedValueOnce(new ReviewTimeBudgetError());

		await expect(maybeSubmitReview({ app, ...baseArgs })).rejects.toThrow(
			ReviewTimeBudgetError,
		);

		const bodies = octokit.request.mock.calls
			.filter(
				([route]) =>
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
			)
			.map(([, params]) => String(params?.body));
		expect(bodies).toHaveLength(1);
		expect(bodies[0]).toContain("time budget");
		expect(bodies[0]).not.toContain("API key");
	});

	it("releases the claim when buildReview throws, so a retry can run", async () => {
		const { app, octokit } = buildMockApp();
		mockBuildReview.mockReset().mockRejectedValueOnce(new Error("agent boom"));

		await expect(maybeSubmitReview({ app, ...baseArgs })).rejects.toThrow(
			"agent boom",
		);

		// hs1: a total agent failure must NOT be silent. GitHub already received a
		// 202 for the webhook, so a surfaced PR comment is the only signal — without
		// it the run vanishes (the failure mode that hid a multi-day provider outage).
		const failureComments = octokit.request.mock.calls.filter(
			([route, params]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments" &&
				typeof params?.body === "string" &&
				params.body.includes("couldn't complete"),
		);
		expect(failureComments).toHaveLength(1);

		// Assert the claim was actually released by the finally block — not merely
		// absent because beforeEach cleared the store. The throwing run above set
		// the claim via setNx; the finally must have deleted it.
		const claimKey = `review-claim:${legacyProviderOf(baseArgs.config.reviewer)}:${baseArgs.owner}/${baseArgs.repo}#${baseArgs.pullNumber}@${pr.head.sha}`;
		expect(kvStore.has(claimKey)).toBe(false);

		// The failed run must not lock the commit out of a retry.
		mockBuildReview.mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});
		await maybeSubmitReview({ app, ...baseArgs });

		expect(mockBuildReview).toHaveBeenCalledTimes(2);
	});

	// 1rq: a stale claim left by a crashed run must auto-expire so the same
	// commit is eligible for a legitimate retry after REVIEW_CLAIM_TTL_SECONDS.
	it("proceeds after the idempotency claim expires (stale-lock recovery)", async () => {
		vi.useFakeTimers();
		const { app } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		// First run posts and keeps the claim.
		await maybeSubmitReview({ app, ...baseArgs });
		expect(mockBuildReview).toHaveBeenCalledTimes(1);

		// Second run on the same commit is blocked by the live claim.
		await maybeSubmitReview({ app, ...baseArgs });
		expect(mockBuildReview).toHaveBeenCalledTimes(1);

		// Advance past the TTL — the claim is now stale.
		vi.advanceTimersByTime(REVIEW_CLAIM_TTL_SECONDS * 1000 + 1);

		// Third run must acquire a fresh claim and run the review.
		await maybeSubmitReview({ app, ...baseArgs });
		expect(mockBuildReview).toHaveBeenCalledTimes(2);
	});

	it("skips submission for draft PRs", async () => {
		const { app, octokit } = buildMockApp();
		mockBuildReview.mockReset();

		const outcome = await maybeSubmitReview({
			app,
			...baseArgs,
			pullRequest: { ...pr, draft: true },
		});

		expect(mockBuildReview).not.toHaveBeenCalled();
		expect(octokit.request).not.toHaveBeenCalled();
		expect(outcome).toEqual({
			status: "skipped",
			reason: "pull request is a draft",
		});
	});

	it("skips submission when buildReview returns null (already reviewed)", async () => {
		const { app, octokit } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue(null);

		const outcome = await maybeSubmitReview({ app, ...baseArgs });

		expect(octokit.request).not.toHaveBeenCalled();
		expect(outcome).toEqual({
			status: "skipped",
			reason: "no new review to post",
		});
	});

	it("reports a distinct skip reason when the commit is already claimed", async () => {
		const { app } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		await maybeSubmitReview({ app, ...baseArgs });
		const outcome = await maybeSubmitReview({ app, ...baseArgs });

		expect(outcome).toEqual({
			status: "skipped",
			reason: "commit already claimed by another run",
		});
	});

	it("posts review with inline comments on success", async () => {
		const { app, octokit } = buildMockApp();
		const review = {
			event: "REQUEST_CHANGES" as const,
			body: "Found issues.",
			comments: [
				{
					path: "src/file.ts",
					line: 2,
					side: "RIGHT" as const,
					body: "Fix this.",
				},
			],
			metadata: {
				...DEFAULT_METADATA,
				generalFindings: 1,
				inlineComments: 1,
			},
		};
		mockBuildReview.mockReset().mockResolvedValue(review);

		const outcome = await maybeSubmitReview({ app, ...baseArgs });
		expect(outcome).toEqual({ status: "posted", event: "REQUEST_CHANGES" });

		const postCall = octokit.request.mock.calls[0];
		assert(postCall);
		const [route, params] = postCall;
		expect(route).toBe(
			"POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
		);
		expect(params.comments).toEqual(review.comments);
		expect(params.event).toBe("REQUEST_CHANGES");

		const checkCall = octokit.request.mock.calls[1];
		assert(checkCall);
		const [checkRoute] = checkCall;
		expect(checkRoute).toBe("POST /repos/{owner}/{repo}/check-runs");
	});

	it("never PATCHes the PR description after posting a review", async () => {
		const { app, request } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const outcome = await maybeSubmitReview({
			app,
			...baseArgs,
			pullRequest: { ...baseArgs.pullRequest, body: "Original description" },
		});

		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
		const patches = request.mock.calls.filter(
			([route]) =>
				typeof route === "string" &&
				route.startsWith("PATCH ") &&
				route.includes("/pulls/{pull_number}"),
		);
		expect(patches).toEqual([]);
		const bodyWrites = request.mock.calls.filter(
			([route, params]) =>
				typeof route === "string" &&
				/^(PATCH|PUT) /.test(route) &&
				params &&
				"body" in params,
		);
		expect(bodyWrites).toEqual([]);
	});

	// 7k7: a 403 on check-run creation (e.g. missing checks:write scope) must
	// not surface to the caller — the review already posted successfully and
	// the check-run is best-effort observability only.
	it("treats a 403 on check-run creation as non-fatal and still reports posted", async () => {
		const request = vi.fn(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/check-runs") {
				const err = Object.assign(new Error("Resource not accessible"), {
					status: 403,
				});
				throw err;
			}
			return { data: {} };
		});
		const app = {
			getInstallationOctokit: vi.fn().mockResolvedValue({ request }),
		} as never;
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const outcome = await maybeSubmitReview({ app, ...baseArgs });

		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
		const reviewPost = request.mock.calls.find(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
		);
		expect(reviewPost).toBeDefined();
	});

	it("retries POST up to 3 times on failure before succeeding", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		// Fail twice, succeed on the third attempt. The existence check
		// (GET .../reviews) run after each failure finds nothing — the
		// failures were real, nothing landed on GitHub's side.
		request.mockImplementation(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				postAttempts++;
				if (postAttempts < 3) throw new Error("422 Unprocessable Entity");
				return { data: { id: 999 } };
			}
			if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				return { data: [] };
			}
			return { data: {} };
		});

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [
				{
					path: "src/file.ts",
					line: 2,
					side: "RIGHT" as const,
					body: "Comment.",
				},
			],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		await promise;

		expect(postAttempts).toBe(3);
		const patchCall = request.mock.calls.find(
			([route]) => route === "PATCH /repos/{owner}/{repo}/pulls/{pull_number}",
		);
		expect(patchCall).toBeUndefined();
		const checkRunCall = request.mock.calls.find(
			([route]) => route === "POST /repos/{owner}/{repo}/check-runs",
		);
		expect(checkRunCall).toBeDefined();
	});

	it("does not repost a duplicate review when a prior attempt actually landed despite the client seeing an error", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		// GitHub actually stores whatever body was sent (marker included) —
		// simulate that by capturing it from the POST and echoing it back
		// from the GET check, rather than hardcoding a body the test can't
		// predict (the marker is a fresh randomUUID generated inside the
		// function under test).
		let landedBody: string | null = null;
		request.mockImplementation(
			async (route: string, opts: { body?: string } = {}) => {
				if (
					route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews"
				) {
					postAttempts++;
					// GitHub processes the write, but the client sees an error
					// anyway (secondary rate limit, dropped connection after
					// commit, timeout past the actual write) — exactly what was
					// observed live: ai-review watch posted a byte-for-byte
					// duplicate review 76s after a secondary-rate-limit error.
					landedBody = opts.body ?? null;
					throw new Error("You have exceeded a secondary rate limit");
				}
				if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
					return {
						data: landedBody ? [{ id: 555, body: landedBody }] : [],
					};
				}
				return { data: {} };
			},
		);

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		const outcome = await promise;

		// Only one POST was attempted — the check after that "failure" found
		// the review already existed on GitHub (carrying the same marker) and
		// returned it instead of retrying, so no duplicate was ever created.
		expect(postAttempts).toBe(1);
		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
	});

	it("finds a matching review beyond the first page on a PR with many prior reviews", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		let landedBody: string | null = null;
		const page1 = Array.from({ length: 100 }, (_, i) => ({
			id: i,
			body: "An unrelated older review.",
		}));
		request.mockImplementation(
			async (route: string, opts: { body?: string; page?: number } = {}) => {
				if (
					route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews"
				) {
					postAttempts++;
					landedBody = opts.body ?? null;
					throw new Error("You have exceeded a secondary rate limit");
				}
				if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
					// The match landed on page 2 — a check capped at page 1 would
					// wrongly conclude nothing exists and retry, creating a real
					// duplicate on exactly the kind of busy PR most likely to hit
					// a secondary rate limit in the first place.
					if (opts.page === 2) {
						return { data: landedBody ? [{ id: 777, body: landedBody }] : [] };
					}
					return { data: page1 };
				}
				return { data: {} };
			},
		);

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect(postAttempts).toBe(1);
		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
	});

	it("refuses to retry — rather than risk a duplicate — when it cannot verify whether a prior attempt landed", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		request.mockImplementation(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				postAttempts++;
				throw new Error("You have exceeded a secondary rate limit");
			}
			if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				// The verification check ITSELF fails — we have no way to know
				// whether the POST above landed. Retrying here is exactly the
				// ambiguous situation that causes a duplicate; the only way to
				// make a duplicate structurally impossible is to refuse to
				// guess rather than assume "not found".
				throw new Error("503 Service Unavailable");
			}
			return { data: {} };
		});

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		const outcome = await promise;

		// Exactly one POST attempt — no blind retry against an unverifiable
		// state. The findings are still preserved via the existing fallback
		// comment path (maybeSubmitReview's outer catch), so nothing is lost;
		// the guarantee is specifically "never post a second review when we
		// can't prove the first didn't land."
		expect(postAttempts).toBe(1);
		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
		const fallbackCall = request.mock.calls.find(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(fallbackCall).toBeDefined();
	});

	it("matches despite whitespace drift on GitHub's round-trip, because the marker is a substring match, not a whole-body comparison", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		let landedBody: string | null = null;
		request.mockImplementation(
			async (route: string, opts: { body?: string } = {}) => {
				if (
					route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews"
				) {
					postAttempts++;
					landedBody = opts.body ?? null;
					throw new Error("You have exceeded a secondary rate limit");
				}
				if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
					// GitHub trims trailing whitespace / normalises line endings on
					// the round-trip — a whole-body `===` comparison would never
					// match this and would silently reproduce the original bug
					// while looking fixed. A substring match on the marker alone
					// is unaffected by drift elsewhere in the body.
					const drifted = landedBody?.trimEnd().replace(/\r\n/g, "\n");
					return { data: drifted ? [{ id: 555, body: drifted }] : [] };
				}
				return { data: {} };
			},
		);

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.\r\n\r\n",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect(postAttempts).toBe(1);
		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
	});

	it("refuses to retry once the page cap is reached, rather than assume absence on a pathologically large PR", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		const fullPage = Array.from({ length: 100 }, (_, i) => ({
			id: i,
			body: "An unrelated older review.",
		}));
		request.mockImplementation(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				postAttempts++;
				throw new Error("You have exceeded a secondary rate limit");
			}
			if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				// Every page is full (100 results, none matching) — the lookup
				// never finds a short page to confirm exhaustion, so it hits the
				// page cap and must report "unknown", not "confirmed absent".
				return { data: fullPage };
			}
			return { data: {} };
		});

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect(postAttempts).toBe(1);
		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
		const fallbackCall = request.mock.calls.find(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(fallbackCall).toBeDefined();
	});

	it("posts an actionable rate-limit comment and no review on RATE_LIMITED", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "RATE_LIMITED",
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: {
				model: "claude-sonnet-5",
				tier1Count: 5,
				tier2Skills: [],
				generalFindings: 0,
				inlineComments: 0,
				cost: 0,
			},
			rateLimitResetAt: "2026-06-09T07:21:30Z",
		});
		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitLocal = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				return { data: {} };
			}),
		};
		const appLocal = {
			getInstallationOctokit: vi.fn(async () => octokitLocal),
		} as never;

		const outcome = await maybeSubmitReview({
			app: appLocal,
			installationId: 1,
			owner: "o",
			repo: "r",
			pullNumber: 7,
			pullRequest: {
				draft: false,
				head: { sha: "sha" },
				additions: 0,
				deletions: 0,
				changed_files: 0,
				title: "t",
				body: null,
			},
			extraInstructions: "",
			force: true,
			config: {
				...baseArgs.config,
				reviewEnabled: true,
				reviewCommentPrefix: "ai-review-bot",
			},
		});

		const comment = requests.find(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(comment?.params.body).toContain("2026-06-09T07:21:30Z");
		expect(
			requests.some((r) => r.route.includes("/pulls/{pull_number}/reviews")),
		).toBe(false);
		expect(outcome).toEqual({ status: "rate_limited" });
	});

	it("reports quota_exhausted and posts no review on QUOTA_EXHAUSTED", async () => {
		const { app, octokit } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});

		const outcome = await maybeSubmitReview({ app, ...baseArgs });

		expect(outcome).toEqual({ status: "quota_exhausted" });
		expect(
			octokit.request.mock.calls.some(
				([route]) =>
					route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
			),
		).toBe(false);
	});

	// ai-review-bot-zm9: under watch's indefinite retry loop, a persistent
	// quota/rate-limit condition must not repost an identical warning comment
	// every cycle — mirror notifyQuotaExhausted's existing issue-path dedup for
	// this PR-comment path too.
	// Dedup now matches the exact posted body, not just the marker (see the
	// rate-limit test below for why) — captured from a real first post, then
	// replayed as the "existing comment" for a second call, so this proves
	// the actual production body round-trips through the dedup check rather
	// than a hand-duplicated fixture string that could drift from it.
	it("does not repost the quota-exhausted comment when one with the same content already exists", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...baseArgs,
		});
		// anthropicreviewbot (PRRT_kwDOSM5cU86Z_qo0): make the fixture-setup
		// failure loud rather than silent — if the POST branch above were never
		// reached, postedBody would stay undefined and the second call's mock
		// would trivially defeat dedup by construction.
		expect(postedBody).toBeDefined();
		expect(postedBody).toContain(quotaCommentMarker("anthropic"));

		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [{ body: postedBody }] };
				}
				return { data: {} };
			}),
		};
		const outcome = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...baseArgs,
		});

		expect(outcome).toEqual({ status: "quota_exhausted" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
	});

	// anthropicreviewbot (PRRT_kwDOSM5cU86Z_qo5) reviewing PR #67: the test
	// above round-trips a real posted body through the dedup check, but since
	// its fixture's quotaProvider ("anthropic") always matches config.reviewer
	// ("anthropic"), it can't distinguish "keyed off config.reviewer" from
	// "keyed off quotaProvider" — a regression that reverted the marker key to
	// quotaProvider would still pass it. This is the invariant test that check
	// was folded away from: quotaProvider is deliberately "unknown" (unset)
	// while config.reviewer stays "anthropic", so only a key derived from
	// config.reviewer can dedupe correctly.
	it("keys the quota-exhausted marker off config.reviewer even when quotaProvider diverges", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: undefined,
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...baseArgs,
		});
		expect(postedBody).toBeDefined();
		expect(postedBody).toContain(quotaCommentMarker("anthropic"));
		expect(postedBody).not.toContain(quotaCommentMarker("unknown"));

		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [{ body: postedBody }] };
				}
				return { data: {} };
			}),
		};
		const outcome = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...baseArgs,
		});

		expect(outcome).toEqual({ status: "quota_exhausted" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
	});

	it("still posts the quota-exhausted comment when only a non-bot user copied its marker", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		const requests: string[] = [];
		const octokit = {
			request: vi.fn(async (route: string) => {
				requests.push(route);
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return {
						data: [
							{
								body: quotaCommentMarker("anthropic"),
								user: { login: "mallory" },
							},
						],
					};
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokit) } as never,
			...baseArgs,
			config: { ...baseArgs.config, appSlug: "anthropicreviewbot" },
		});
		expect(requests).toContain(
			"POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
	});

	// codexreviewbot (PRRT_kwDOSM5cU86Z_xF1 / _xGF) reviewing PR #67's own
	// 2f66390 commit: the exact-body-match fix is correct for RATE_LIMITED
	// (its variable text — reset time — IS the signal a new warning exists),
	// but the quota-exhausted body ALSO embeds `providerLabel(quotaProvider)`,
	// whose value can drift (e.g. "anthropic" on one cycle, unset/"unknown" on
	// a retry for the same underlying condition) independent of the marker.
	// Exact-body matching on that path would miss the existing comment and
	// repost on every drift — reintroducing the very spam this dedup exists
	// to stop, just on the quota path instead of the rate-limit path.
	it("dedupes the quota-exhausted comment by marker even when the quotaProvider label text drifts between cycles", async () => {
		mockBuildReview.mockReset().mockResolvedValueOnce({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic",
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...baseArgs,
		});
		expect(postedBody).toBeDefined();
		expect(postedBody).toContain("Anthropic");

		// Same underlying condition, same config.reviewer, but this retry's
		// quotaProvider is unset — the human-facing label text differs even
		// though the marker (keyed off config.reviewer) does not.
		mockBuildReview.mockReset().mockResolvedValueOnce({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: undefined,
		});
		const requests2: Array<{
			route: string;
			params: Record<string, unknown>;
		}> = [];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests2.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [{ body: postedBody }] };
				}
				return { data: {} };
			}),
		};
		const outcome2 = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...baseArgs,
		});

		expect(outcome2).toEqual({ status: "quota_exhausted" });
		const posts2 = requests2.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts2).toHaveLength(0);
	});

	// Found by sourcery-ai reviewing PR #67: hasExistingComment's own docstring
	// says a malformed response is treated as "no existing comment", but a
	// thrown network/Octokit error from the GET itself was never caught and
	// would reject the whole maybeSubmitReview call — blocking the
	// quota/rate-limit warning from posting at all on a transient API blip,
	// worse than the duplicate-comment problem this dedup exists to fix.
	it("treats a failed comment-list request as no existing comment, rather than rejecting the review", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		const octokitLocal = {
			request: vi.fn(async (route: string) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					throw new Error("ETIMEDOUT");
				}
				return { data: {} };
			}),
		};
		const appLocal = {
			getInstallationOctokit: vi.fn(async () => octokitLocal),
		} as never;

		const outcome = await maybeSubmitReview({ app: appLocal, ...baseArgs });

		expect(outcome).toEqual({ status: "quota_exhausted" });
		const posts = octokitLocal.request.mock.calls.filter(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(1);
	});

	// codexreviewbot (PRRT_kwDOSM5cU86Z_cHu / ikk9l) reviewing PR #67: the
	// try/catch above must absorb only the network/Octokit request failure —
	// wrapping the whole pagination loop also downgrades a bug in the
	// per-comment `.body` access below (anthropicreviewbot,
	// PRRT_kwDOSM5cU86Z_7r_) to "no existing comment", which would silently
	// start reposting duplicate warnings instead of surfacing the bug. A
	// comment whose `.body` getter throws simulates that failure and must
	// propagate out of hasExistingComment entirely.
	it("propagates a non-request error from the local scan instead of swallowing it as no-existing-comment", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		const octokitLocal = {
			request: vi.fn(async (route: string) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return {
						data: [
							{
								get body(): string {
									throw new Error("local scan bug");
								},
							},
						],
					};
				}
				return { data: {} };
			}),
		};
		const appLocal = {
			getInstallationOctokit: vi.fn(async () => octokitLocal),
		} as never;

		await expect(
			maybeSubmitReview({ app: appLocal, ...baseArgs }),
		).rejects.toThrow("local scan bug");
		// anthropicreviewbot (PRRT_kwDOSM5cU86Z_7rb): a future change that
		// caught the scan error and posted anyway would still throw (since the
		// throw happens inside the outer try in maybeSubmitReview) — assert no
		// POST was made too, to rule that out explicitly.
		const posts = octokitLocal.request.mock.calls.filter(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
	});

	// anthropicreviewbot (PRRT_kwDOSM5cU86Z_qoq) reviewing PR #67: the switch
	// from marker-substring to exact-body matching is more precise but also
	// more brittle — a trailing-newline difference between the
	// locally-constructed body and what GitHub's API echoes back would defeat
	// the match entirely. trimEnd() on both sides tolerates that without
	// reintroducing the marker-substring false-positive it replaced.
	it("matches an existing comment despite trailing-whitespace drift from GitHub's API", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...baseArgs,
		});
		expect(postedBody).toBeDefined();

		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					// GitHub echoes the body back with an added trailing newline.
					return { data: [{ body: `${postedBody}\n` }] };
				}
				return { data: {} };
			}),
		};

		const outcome = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...baseArgs,
		});

		expect(outcome).toEqual({ status: "quota_exhausted" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
	});

	const rateLimitedBaseArgs = {
		installationId: 1,
		owner: "o",
		repo: "r",
		pullNumber: 7,
		pullRequest: {
			draft: false,
			head: { sha: "sha" },
			additions: 0,
			deletions: 0,
			changed_files: 0,
			title: "t",
			body: null,
		},
		extraInstructions: "",
		force: true,
		config: {
			...baseArgs.config,
			reviewEnabled: true,
			reviewCommentPrefix: "ai-review-bot",
		},
	};

	it("does not repost the rate-limit comment when one with the same content already exists", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "RATE_LIMITED",
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			rateLimitResetAt: "2026-06-09T07:21:30Z",
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...rateLimitedBaseArgs,
		});
		// anthropicreviewbot (PRRT_kwDOSM5cU86Z_qo3): same fixture-setup guard as
		// the quota-exhausted test above.
		expect(postedBody).toBeDefined();
		expect(postedBody).toContain(rateLimitCommentMarker("anthropic"));
		expect(postedBody).toContain("2026-06-09T07:21:30Z");

		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [{ body: postedBody }] };
				}
				return { data: {} };
			}),
		};
		const outcome = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...rateLimitedBaseArgs,
		});

		expect(outcome).toEqual({ status: "rate_limited" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
	});

	// Found by codexreviewbot reviewing PR #67: marker-only dedup would
	// suppress a genuinely NEW rate-limit warning if the reset time changed
	// between windows, pinning a stale timestamp in the PR indefinitely.
	// Matching the full body means a changed reset time is correctly treated
	// as new content and reposted.
	it("reposts the rate-limit comment when the reset time has changed since the last warning", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "RATE_LIMITED",
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			rateLimitResetAt: "2026-06-09T07:21:30Z",
		});
		const staleExisting = {
			body: `${rateLimitCommentMarker("anthropic")}\n⚠️ **[ai-review-bot]** Review couldn't run — the model is rate-limited (input-token budget). Budget resets at 2026-06-09T05:00:00Z. Push again after that, or it will auto-retry on your next commit.`,
		};
		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitLocal = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [staleExisting] };
				}
				return { data: {} };
			}),
		};

		const outcome = await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitLocal) } as never,
			...rateLimitedBaseArgs,
		});

		expect(outcome).toEqual({ status: "rate_limited" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(1);
		expect(posts[0]?.params.body).toContain("2026-06-09T07:21:30Z");
		// anthropicreviewbot (PRRT_kwDOSM5cU86Z_qo_): a bug that posted a comment
		// containing BOTH the old and new reset times would still pass the
		// `.toContain` assertion above — assert the stale timestamp is gone too.
		expect(posts[0]?.params.body).not.toContain("2026-06-09T05:00:00Z");
	});

	// rg4: when the Anthropic API returns retryAfterSeconds instead of
	// rateLimitResetAt, the relative countdown drifts between concurrent
	// synchronize events ("retry in ~300s" vs "retry in ~270s"), so
	// full-body equality would miss the existing comment and post a duplicate.
	// Marker-only matching is the correct backstop when no stable reset time
	// is available.
	it("deduplicates the rate-limit comment when only retryAfterSeconds is present", async () => {
		const makeReview = (retryAfterSeconds: number) => ({
			event: "RATE_LIMITED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			rateLimitResetAt: undefined,
			rateLimitRetryAfterSeconds: retryAfterSeconds,
		});

		mockBuildReview.mockReset().mockResolvedValue(makeReview(300));
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...rateLimitedBaseArgs,
		});
		expect(postedBody).toBeDefined();
		expect(postedBody).toContain("retry in ~300s");

		// Second synchronize event 30 s later: retryAfterSeconds has drifted to
		// 270 — the body differs, but the marker-only matcher must dedup it.
		mockBuildReview.mockReset().mockResolvedValue(makeReview(270));
		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [{ body: postedBody }] };
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...rateLimitedBaseArgs,
		});

		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
	});

	// Found by anthropicreviewbot/codexreviewbot/llamapreview on PR #67's own
	// review: a single GET with no pagination means a match beyond GitHub's
	// default page size (30) is never found, so the dedup silently fails on
	// busy PRs — exactly the spam scenario ai-review-bot-zm9 was fixed to stop.
	it("finds an existing matching comment on a later page, not just the first page", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...baseArgs,
		});
		// anthropicreviewbot (PRRT_kwDOSM5cU86Z_qpK / codexreviewbot 0Kw): make
		// the fixture-setup failure loud rather than silent — if the POST
		// branch above were never reached, postedBody would stay undefined and
		// page2 below would trivially defeat dedup by construction.
		expect(postedBody).toBeDefined();

		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const page1 = Array.from({ length: 100 }, (_, i) => ({
			body: `unrelated comment ${i}`,
		}));
		const page2 = [{ body: postedBody }];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: params.page === 2 ? page2 : page1 };
				}
				return { data: {} };
			}),
		};

		const outcome = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...baseArgs,
		});

		expect(outcome).toEqual({ status: "quota_exhausted" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
		const listCalls = requests.filter(
			(r) =>
				r.route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(listCalls).toHaveLength(2);
		// codexreviewbot (0Kw): pin the per_page/page contract itself, not just
		// the call count — a regression that dropped per_page or reused page:1
		// would still pass a bare-length assertion.
		expect(listCalls[0]?.params).toMatchObject({ per_page: 100, page: 1 });
		expect(listCalls[1]?.params).toMatchObject({ per_page: 100, page: 2 });
	});

	// codexreviewbot (PRRT_kwDOSM5cU86Z-0Kr / -0Kv) reviewing PR #67: the old
	// fixed 10-page cap (1000 comments) meant hasExistingComment gave up before
	// reaching a marker that existed on page 11+ of a busy, long-lived PR —
	// exactly the watch-loop scenario this dedup exists to protect — and
	// reposted the same quota/rate-limit warning. HAS_EXISTING_COMMENT_MAX_PAGES
	// is now high enough that this passes.
	it("finds a matching comment beyond the old 10-page cap on very busy PRs", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		let postedBody: string | undefined;
		const octokitFirst = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: [] };
				}
				if (
					route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					postedBody = params.body as string;
				}
				return { data: {} };
			}),
		};
		await maybeSubmitReview({
			app: { getInstallationOctokit: vi.fn(async () => octokitFirst) } as never,
			...baseArgs,
		});
		expect(postedBody).toBeDefined();

		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const fullPage = Array.from({ length: 100 }, (_, i) => ({
			body: `unrelated comment ${i}`,
		}));
		const matchPage = [{ body: postedBody }];
		const octokitSecond = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: params.page === 11 ? matchPage : fullPage };
				}
				return { data: {} };
			}),
		};

		const outcome = await maybeSubmitReview({
			app: {
				getInstallationOctokit: vi.fn(async () => octokitSecond),
			} as never,
			...baseArgs,
		});

		expect(outcome).toEqual({ status: "quota_exhausted" });
		const posts = requests.filter(
			(r) =>
				r.route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(posts).toHaveLength(0);
		const listCalls = requests.filter(
			(r) =>
				r.route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(listCalls).toHaveLength(11);
	});

	it("stops paginating once a page returns fewer than per_page comments", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "QUOTA_EXHAUSTED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			quotaProvider: "anthropic" as const,
		});
		const requests: Array<{ route: string; params: Record<string, unknown> }> =
			[];
		const page1 = Array.from({ length: 100 }, (_, i) => ({
			body: `unrelated comment ${i}`,
		}));
		const page2 = [{ body: "unrelated last comment" }]; // < per_page(100) — no page 3
		const octokitLocal = {
			request: vi.fn(async (route: string, params: Record<string, unknown>) => {
				requests.push({ route, params });
				if (
					route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				) {
					return { data: params.page === 2 ? page2 : page1 };
				}
				return { data: {} };
			}),
		};
		const appLocal = {
			getInstallationOctokit: vi.fn(async () => octokitLocal),
		} as never;

		await maybeSubmitReview({ app: appLocal, ...baseArgs });

		const listCalls = requests.filter(
			(r) =>
				r.route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(listCalls).toHaveLength(2);
	});

	it("posts fallback comment with findings when all retries are exhausted", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		let postAttempts = 0;
		// All 3 review attempts genuinely fail (the existence check after each
		// finds nothing on GitHub's side); the fallback comment then succeeds.
		request.mockImplementation(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				postAttempts++;
				throw new Error("422 Unprocessable Entity");
			}
			if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				return { data: [] };
			}
			return { data: {} };
		});

		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [
				{
					path: "src/file.ts",
					line: 2,
					side: "RIGHT" as const,
					body: "Inline comment.",
				},
			],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		const outcome = await promise;

		expect(postAttempts).toBe(3);

		const fallbackCall = request.mock.calls.find(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(fallbackCall).toBeDefined();
		const [fallbackRoute, fallbackParams] = fallbackCall as [
			string,
			{ body: string },
		];
		expect(fallbackRoute).toBe(
			"POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(fallbackParams.body).toContain("⚠️");
		expect(fallbackParams.body).toContain("422 Unprocessable Entity");
		expect(fallbackParams.body).toContain("Review body.");
		expect(fallbackParams.body).toContain("src/file.ts:2");

		// The fallback comment preserved the findings — from the caller's
		// perspective that is a real post, not a skip.
		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
	});

	it("keeps the full body of a long inline finding in the fallback comment, neutralized and fenced", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		request.mockImplementation(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				throw new Error("422 Unprocessable Entity");
			}
			if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				return { data: [] };
			}
			return { data: {} };
		});
		const tail = "TAIL-OF-A-LONG-FINDING";
		const longBody = `${"x".repeat(400)}\n\`\`\`ts\nconst a = 1;\n\`\`\`\n${tail}\n<!-- ai-review:forged -->`;
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [
				{
					path: "src/file.ts",
					line: 2,
					side: "RIGHT" as const,
					body: longBody,
				},
			],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs });
		await vi.runAllTimersAsync();
		await promise;

		const posted = request.mock.calls.find(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		)?.[1] as { body: string };
		expect(posted.body).toContain(tail);
		expect(posted.body).toContain("x".repeat(400));
		expect(posted.body).toContain("````");
		expect(posted.body).not.toContain("ai-review:forged");
	});

	it("keeps the claim after a successful fallback comment so the commit is not re-billed", async () => {
		vi.useFakeTimers();
		const { app, request } = buildMockApp();
		// All 3 review POSTs genuinely fail (the existence check after each
		// finds nothing on GitHub's side); the fallback comment then succeeds.
		request.mockImplementation(async (route: string) => {
			if (route === "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				throw new Error("422 Unprocessable Entity");
			}
			if (route === "GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews") {
				return { data: [] };
			}
			return { data: {} };
		});
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		const promise = maybeSubmitReview({ app, ...baseArgs }).catch(() => {});
		await vi.runAllTimersAsync();
		await promise;

		// Findings were delivered via the fallback comment, so the claim must be
		// retained (TTL backstop only) — releasing it would let a redelivery re-run
		// the agents and double-bill the same commit.
		const claimKey = `review-claim:${legacyProviderOf(baseArgs.config.reviewer)}:${baseArgs.owner}/${baseArgs.repo}#${baseArgs.pullNumber}@${pr.head.sha}`;
		expect(kvStore.has(claimKey)).toBe(true);
	});

	it("releases the claim when the RATE_LIMITED fallback comment POST throws", async () => {
		const { app, request } = buildMockApp();
		// The rate-limit fallback comment POST fails. Because a rate-limited run
		// spends no model budget, the outer finally must still release the claim
		// so the commit stays eligible for retry on the next delivery.
		request.mockRejectedValue(new Error("503 Service Unavailable"));
		mockBuildReview.mockReset().mockResolvedValue({
			event: "RATE_LIMITED" as const,
			body: "",
			comments: [],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			rateLimitResetAt: "2026-06-09T07:21:30Z",
		});

		await maybeSubmitReview({ app, ...baseArgs }).catch(() => {});

		const claimKey = `review-claim:${legacyProviderOf(baseArgs.config.reviewer)}:${baseArgs.owner}/${baseArgs.repo}#${baseArgs.pullNumber}@${pr.head.sha}`;
		expect(kvStore.has(claimKey)).toBe(false);
	});

	it("persists posted comments when feedbackEnabled and a review with comments is posted", async () => {
		(buildReview as ReturnType<typeof vi.fn>).mockResolvedValue({
			event: "COMMENT",
			body: "b",
			comments: [{ path: "src/x.ts", line: 10, body: "c", side: "RIGHT" }],
			validLinesByPath: new Map(),
			metadata: {
				model: "m",
				tier1Count: 5,
				tier2Skills: [],
				generalFindings: 0,
				inlineComments: 1,
				cost: 0,
			},
			commentProvenance: new Map([
				["src/x.ts:10", { skills: ["code-reviewer.md"], title: "Bug" }],
			]),
		});
		const octokit = {
			request: vi.fn(async (route: string) =>
				route.includes("/reviews") ? { data: { id: 55 } } : { data: {} },
			),
			paginate: vi.fn(async () => []),
		};
		const app = { getInstallationOctokit: vi.fn(async () => octokit) } as never;

		await maybeSubmitReview({
			app,
			installationId: 5,
			owner: "o",
			repo: "r",
			pullNumber: 7,
			pullRequest: {
				draft: false,
				head: { sha: "sha" },
				additions: 0,
				deletions: 0,
				changed_files: 0,
				title: "t",
				body: null,
			},
			extraInstructions: "",
			force: true,
			config: {
				reviewEnabled: true,
				reviewCommentPrefix: "ai-review-bot",
				reviewer: "claude",
				feedbackEnabled: true,
				improveEnabled: false,
				improveCarrierEnabled: false,
			} as never,
		});

		expect(persistPostedComments).toHaveBeenCalledWith(
			expect.objectContaining({
				owner: "o",
				repo: "r",
				pr: 7,
				reviewId: 55,
				installationId: 5,
				reviewer: "claude",
				headSha: "sha",
				provenance: new Map([
					["src/x.ts:10", { skills: ["code-reviewer.md"], title: "Bug" }],
				]),
			}),
		);
	});

	it("does NOT persist when feedbackEnabled is false", async () => {
		(persistPostedComments as ReturnType<typeof vi.fn>).mockClear();
		(buildReview as ReturnType<typeof vi.fn>).mockResolvedValue({
			event: "COMMENT",
			body: "b",
			comments: [{ path: "src/x.ts", line: 10, body: "c", side: "RIGHT" }],
			validLinesByPath: new Map(),
			metadata: {
				model: "m",
				tier1Count: 5,
				tier2Skills: [],
				generalFindings: 0,
				inlineComments: 1,
				cost: 0,
			},
			commentProvenance: new Map([
				["src/x.ts:10", { skills: ["code-reviewer.md"], title: "Bug" }],
			]),
		});
		const octokit = {
			request: vi.fn(async (route: string) =>
				route.includes("/reviews") ? { data: { id: 55 } } : { data: {} },
			),
			paginate: vi.fn(async () => []),
		};
		const app = { getInstallationOctokit: vi.fn(async () => octokit) } as never;
		await maybeSubmitReview({
			app,
			installationId: 5,
			owner: "o",
			repo: "r",
			pullNumber: 7,
			pullRequest: {
				draft: false,
				head: { sha: "sha" },
				additions: 0,
				deletions: 0,
				changed_files: 0,
				title: "t",
				body: null,
			},
			extraInstructions: "",
			force: true,
			config: {
				reviewEnabled: true,
				reviewCommentPrefix: "ai-review-bot",
				reviewer: "claude",
				feedbackEnabled: false,
				improveEnabled: false,
				improveCarrierEnabled: false,
			} as never,
		});
		expect(persistPostedComments).not.toHaveBeenCalled();
	});

	it("a persistence failure does not fail the review", async () => {
		(persistPostedComments as ReturnType<typeof vi.fn>).mockRejectedValueOnce(
			new Error("kv down"),
		);
		(buildReview as ReturnType<typeof vi.fn>).mockResolvedValue({
			event: "COMMENT",
			body: "b",
			comments: [{ path: "src/x.ts", line: 10, body: "c", side: "RIGHT" }],
			validLinesByPath: new Map(),
			metadata: {
				model: "m",
				tier1Count: 5,
				tier2Skills: [],
				generalFindings: 0,
				inlineComments: 1,
				cost: 0,
			},
			commentProvenance: new Map([
				["src/x.ts:10", { skills: ["x"], title: "t" }],
			]),
		});
		const octokit = {
			request: vi.fn(async (route: string) =>
				route.includes("/reviews") ? { data: { id: 55 } } : { data: {} },
			),
			paginate: vi.fn(async () => []),
		};
		const app = { getInstallationOctokit: vi.fn(async () => octokit) } as never;
		await expect(
			maybeSubmitReview({
				app,
				installationId: 5,
				owner: "o",
				repo: "r",
				pullNumber: 7,
				pullRequest: {
					draft: false,
					head: { sha: "sha" },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
				extraInstructions: "",
				force: true,
				config: {
					reviewEnabled: true,
					reviewCommentPrefix: "ai-review-bot",
					reviewer: "claude",
					feedbackEnabled: true,
					improveEnabled: false,
					improveCarrierEnabled: false,
				} as never,
			}),
		).resolves.not.toThrow();
	});

	it("threads auth through to buildReview when provided", async () => {
		const { app } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});
		const auth = {
			mode: "oauth" as const,
			provider: "anthropic" as const,
			token: "tok",
			baseURL: "https://api.example.test",
			headers: {},
			fetch: vi.fn() as unknown as typeof fetch,
		};

		await maybeSubmitReview({ app, ...baseArgs, auth });

		expect(mockBuildReview).toHaveBeenCalledWith(
			expect.objectContaining({ auth }),
		);
	});

	it("passes auth as undefined when not provided (unchanged webhook behavior)", async () => {
		const { app } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});

		await maybeSubmitReview({ app, ...baseArgs });

		expect(mockBuildReview).toHaveBeenCalledWith(
			expect.objectContaining({ auth: undefined }),
		);
	});

	describe("reviewer identity in persisted keys", () => {
		const claimKeyFor = async (reviewer: string) => {
			kvStore.clear();
			mockBuildReview.mockReset().mockResolvedValue({
				event: "COMMENT" as const,
				body: "Review body.",
				comments: [],
				metadata: DEFAULT_METADATA,
			});
			await maybeSubmitReview({
				app: buildMockApp().app,
				...baseArgs,
				config: { ...baseArgs.config, reviewer },
			});
			return [...kvStore.keys()].filter((k) => k.startsWith("review-claim:"));
		};

		it("claim key for claude is byte-identical to the old key", async () => {
			expect(await claimKeyFor("claude")).toEqual([
				`review-claim:anthropic:owner/repo#1@${pr.head.sha}`,
			]);
		});

		it("claim key for codex is byte-identical to the old key", async () => {
			expect(await claimKeyFor("codex")).toEqual([
				`review-claim:openai:owner/repo#1@${pr.head.sha}`,
			]);
		});

		it("two reviewers on the same provider get different claim keys", async () => {
			const claude = await claimKeyFor("claude");
			const lite = await claimKeyFor("claude-lite");
			expect(lite).toEqual([
				`review-claim:claude-lite:owner/repo#1@${pr.head.sha}`,
			]);
			expect(lite).not.toEqual(claude);
		});

		const quotaBody = async (reviewer: string) => {
			mockBuildReview.mockReset().mockResolvedValue({
				event: "QUOTA_EXHAUSTED" as const,
				body: "",
				comments: [],
				validLinesByPath: new Map(),
				metadata: DEFAULT_METADATA,
				quotaProvider: "anthropic",
			});
			let posted = "";
			const octokit = {
				request: vi.fn(
					async (route: string, params: Record<string, unknown>) => {
						if (route.startsWith("GET") && route.includes("/comments"))
							return { data: [] };
						if (route.startsWith("POST") && route.includes("/comments"))
							posted = params.body as string;
						return { data: {} };
					},
				),
			};
			kvStore.clear();
			await maybeSubmitReview({
				app: { getInstallationOctokit: vi.fn(async () => octokit) } as never,
				...baseArgs,
				config: { ...baseArgs.config, reviewer },
			});
			return posted;
		};

		it("quota-exhausted marker for claude is the old string", async () => {
			expect(await quotaBody("claude")).toContain(
				"<!-- ai-review:quota-exhausted-comment:anthropic -->",
			);
		});

		it("quota-exhausted marker for gemini embeds gemini", async () => {
			const body = await quotaBody("gemini");
			expect(body).toContain(
				"<!-- ai-review:quota-exhausted-comment:gemini -->",
			);
			expect(body).not.toContain("quota-exhausted-comment:anthropic");
		});
	});
});

describe("runScheduledReview", () => {
	beforeEach(() => {
		kvStore.clear();
	});

	const message: ReviewRunMessage = {
		provider: "anthropic",
		owner: "owner",
		repo: "repo",
		pullNumber: 1,
		headSha: "abc1234567890def",
		action: "synchronize",
		installationId: 123,
		runId: "01JTESTRUNID0000000000000A",
	};

	describe("sandbox dispatch", () => {
		const SAME = "SAME";
		const pullOctokit = () => ({
			paginate: vi.fn(async () => []),
			request: vi.fn(async () => ({
				data: {
					draft: false,
					head: { sha: SAME },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
			})),
		});
		const appOf = (octokit: unknown) =>
			({ getInstallationOctokit: vi.fn(async () => octokit) }) as never;
		const config = { ...baseArgs.config, reviewEnabled: false };

		beforeEach(() => {
			sandboxMocks.enabled.mockReset().mockReturnValue(true);
			sandboxMocks.buildDeps.mockReset().mockReturnValue({ deps: true });
			sandboxMocks.run.mockReset().mockResolvedValue("posted");
		});

		afterEach(() => {
			sandboxMocks.enabled.mockReset().mockReturnValue(false);
		});

		it("hands the run to the sandbox when the path is on", async () => {
			const octokit = pullOctokit();

			const result = await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(octokit),
				config,
			);

			expect(result).toEqual({ status: "reviewed" });
			expect(sandboxMocks.run).toHaveBeenCalledTimes(1);
			expect(octokit.request).not.toHaveBeenCalled();
		});

		it("gives the sandbox path overrides that carry the REVIEW.md rules", async () => {
			const rules = {
				files: [
					{ path: "REVIEW.md", dir: "", text: "Skip nits.", truncated: false },
				],
				notes: [],
			};
			await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(pullOctokit()),
				config,
			);
			const { loadOverrides } = sandboxMocks.buildDeps.mock.calls[0]?.[0] as {
				loadOverrides: () => Promise<{
					overrides?: { reviewRules?: unknown };
				}>;
			};
			mockFetchReviewRules.mockResolvedValueOnce(rules);
			expect((await loadOverrides()).overrides?.reviewRules).toEqual(rules);
		});

		it("forwards the changed paths to the rules fetch from the sandbox loader", async () => {
			await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(pullOctokit()),
				config,
			);
			const { loadOverrides } = sandboxMocks.buildDeps.mock.calls[0]?.[0] as {
				loadOverrides: (paths?: string[]) => Promise<unknown>;
			};
			mockFetchReviewRules.mockClear();
			await loadOverrides(["a/b.ts"]);
			expect(mockFetchReviewRules).toHaveBeenCalledWith(
				expect.objectContaining({ changedPaths: ["a/b.ts"] }),
			);
		});

		it("reports a superseded sandbox run as superseded", async () => {
			sandboxMocks.run.mockResolvedValue("superseded");
			const result = await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(pullOctokit()),
				config,
			);
			expect(result).toEqual({ status: "superseded" });
		});

		it("never enters the sandbox for a diff-only handoff", async () => {
			const result = await runScheduledReview(
				{ ...message, headSha: SAME, mode: "diff-only" },
				appOf(pullOctokit()),
				config,
			);

			expect(result).toEqual({ status: "reviewed" });
			expect(sandboxMocks.run).not.toHaveBeenCalled();
			expect(sandboxMocks.buildDeps).not.toHaveBeenCalled();
		});

		it("runs diff-only when the sandbox path is off or unconfigured", async () => {
			sandboxMocks.enabled.mockReturnValue(false);
			await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(pullOctokit()),
				config,
			);
			sandboxMocks.enabled.mockReturnValue(true);
			sandboxMocks.buildDeps.mockReturnValue(null);
			await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(pullOctokit()),
				config,
			);

			expect(sandboxMocks.run).not.toHaveBeenCalled();
		});

		it("reports the diff-only status when the sandbox falls back", async () => {
			const octokit = pullOctokit();
			octokit.request.mockImplementation(async () => ({
				data: {
					draft: false,
					head: { sha: "MOVED" },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
			}));
			sandboxMocks.run.mockImplementation(async () => {
				const deps = sandboxMocks.buildDeps.mock.calls[0]?.[0];
				await deps.diffOnly();
				return "fallback";
			});

			const result = await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(octokit),
				config,
			);

			expect(result).toEqual({ status: "superseded" });
		});

		it("runs diff-only when building the sandbox dependencies throws", async () => {
			sandboxMocks.buildDeps.mockImplementation(() => {
				throw new Error("sandbox client unavailable");
			});
			const error = vi
				.spyOn(console, "error")
				.mockImplementation(() => undefined);

			const result = await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(pullOctokit()),
				config,
			);

			expect(result).toEqual({ status: "reviewed" });
			expect(sandboxMocks.run).not.toHaveBeenCalled();
			expect(error).toHaveBeenCalledWith(
				"sandbox setup failed; running the diff-only review",
				expect.objectContaining({ error: expect.any(Error) }),
			);
			error.mockRestore();
		});

		it("does not swallow an error from the sandbox run itself", async () => {
			sandboxMocks.run.mockRejectedValue(new Error("redis down"));
			await expect(
				runScheduledReview(
					{ ...message, headSha: SAME },
					appOf(pullOctokit()),
					config,
				),
			).rejects.toThrow("redis down");
		});

		it("falls back to the diff-only review through the injected closure", async () => {
			const octokit = pullOctokit();
			sandboxMocks.run.mockImplementation(async () => {
				const deps = sandboxMocks.buildDeps.mock.calls[0]?.[0];
				expect(await deps.diffOnly()).toBe("reviewed");
				return "fallback";
			});

			const result = await runScheduledReview(
				{ ...message, headSha: SAME },
				appOf(octokit),
				config,
			);

			expect(result).toEqual({ status: "reviewed" });
			expect(octokit.request).toHaveBeenCalledWith(
				"GET /repos/{owner}/{repo}/pulls/{pull_number}",
				expect.anything(),
			);
		});
	});

	it("no-ops (superseded) when the PR head has moved past the scheduled SHA", async () => {
		mockBuildReview.mockReset();
		const octokit = {
			paginate: vi.fn(async () => []),
			request: vi.fn(async (_route: string) => ({
				data: {
					draft: false,
					head: { sha: "NEWER" },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
			})),
		};
		const app = { getInstallationOctokit: vi.fn(async () => octokit) } as never;

		const result = await runScheduledReview(
			{ ...message, headSha: "OLD" },
			app,
			baseArgs.config,
		);

		expect(result).toEqual({ status: "superseded" });
		// Only the GET pulls call happened — no review work was attempted.
		expect(mockBuildReview).not.toHaveBeenCalled();
		expect(octokit.request).toHaveBeenCalledTimes(1);
		expect(octokit.request.mock.calls[0]?.[0]).toBe(
			"GET /repos/{owner}/{repo}/pulls/{pull_number}",
		);
	});

	it("runs the review (reviewed) when the PR head still matches the scheduled SHA", async () => {
		mockBuildReview.mockReset();
		const octokit = {
			// No peer reviews and none expected, so the peer gate resolves
			// immediately and the review proceeds on this pass.
			paginate: vi.fn(async () => []),
			request: vi.fn(async (_route: string) => ({
				data: {
					draft: false,
					head: { sha: "SAME" },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
			})),
		};
		const app = { getInstallationOctokit: vi.fn(async () => octokit) } as never;

		// reviewEnabled=false makes maybeSubmitReview a cheap early-return no-op.
		const result = await runScheduledReview(
			{ ...message, headSha: "SAME" },
			app,
			{
				...baseArgs.config,
				reviewEnabled: false,
			},
		);

		expect(result).toEqual({ status: "reviewed" });
	});

	it("passes requestStartedAtMs from runScheduledReview to buildReview", async () => {
		mockBuildReview.mockReset().mockResolvedValue(null);
		const octokit = {
			paginate: vi.fn(async () => []),
			request: vi.fn(async (_route: string) => ({
				data: {
					draft: false,
					head: { sha: "SAME" },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
			})),
		};
		const app = { getInstallationOctokit: vi.fn(async () => octokit) } as never;
		await runScheduledReview(
			{ ...message, headSha: "SAME" },
			app,
			baseArgs.config,
			1_700_000_000_000,
		);
		expect(mockBuildReview).toHaveBeenCalledWith(
			expect.objectContaining({ requestStartedAtMs: 1_700_000_000_000 }),
		);
	});

	it("reviews immediately without polling reviews or searching for peer bots", async () => {
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [],
			metadata: DEFAULT_METADATA,
		});
		mockScheduleReview.mockClear();
		const paginate = vi.fn(async (_route: string) => [
			{ user: { login: "coderabbitai[bot]" }, commit_id: "OLDER" },
		]);
		const request = vi.fn(async (route: string) => {
			if (route.includes("/search/issues")) {
				return { data: { total_count: 5 } };
			}
			return {
				data: {
					draft: false,
					head: { sha: "SAME" },
					additions: 0,
					deletions: 0,
					changed_files: 0,
					title: "t",
					body: null,
				},
			};
		});
		const app = {
			getInstallationOctokit: vi.fn(async () => ({ paginate, request })),
		} as never;

		const result = await runScheduledReview(
			{ ...message, headSha: "SAME" },
			app,
			{
				reviewEnabled: true,
				reviewCommentPrefix: "ai-review-bot",
				reviewer: "claude",
			} as never,
		);

		expect(result).toEqual({ status: "reviewed" });
		expect(
			paginate.mock.calls.some(([route]) => route.endsWith("/reviews")),
		).toBe(false);
		expect(
			request.mock.calls.some(([route]) => route.includes("/search/issues")),
		).toBe(false);
		expect(mockScheduleReview).not.toHaveBeenCalled();
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});
});

describe("run identity wiring", () => {
	const SNAPSHOT_ENV = { ...process.env };
	const KEY =
		"-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7\n-----END PRIVATE KEY-----";
	const SHA = "abc1234567890def";
	const claimKey = `review-claim:anthropic:owner/repo#1@${SHA}`;
	const message: ReviewRunMessage = {
		provider: "anthropic",
		owner: "owner",
		repo: "repo",
		pullNumber: 1,
		headSha: SHA,
		action: "synchronize",
		installationId: 123,
		runId: "01JTESTRUNID0000000000000A",
	};
	const appFor = () => {
		const octokit = {
			paginate: vi.fn(async () => []),
			request: vi.fn(async () => ({
				data: { ...pr, head: { ...pr.head, sha: SHA } },
			})),
		};
		return { getInstallationOctokit: vi.fn(async () => octokit) } as never;
	};

	beforeEach(() => {
		kvStore.clear();
		mockScheduleReview.mockReset().mockResolvedValue(null);
		mockBuildReview.mockReset().mockResolvedValue(null);
		Object.assign(process.env, {
			GITHUB_APP_ID: "123",
			GITHUB_APP_PRIVATE_KEY: KEY,
			GITHUB_WEBHOOK_SECRET: "secret",
			ANTHROPIC_API_KEY: "sk-ant",
		});
	});
	afterEach(() => {
		for (const k of Object.keys(process.env))
			if (!(k in SNAPSHOT_ENV)) delete process.env[k];
		Object.assign(process.env, SNAPSHOT_ENV);
	});

	it("runScheduledReview stores a claim owned by the message's runId", async () => {
		let claim: string | undefined;
		mockBuildReview.mockImplementation(async () => {
			claim = kvStore.get(claimKey);
			return null;
		});
		await runScheduledReview(message, appFor(), baseArgs.config);
		expect(JSON.parse(claim as string).runId).toBe(message.runId);
	});

	it("two overlapping deliveries of one message produce exactly one review run", async () => {
		let open!: () => void;
		const gate = new Promise<void>((resolve) => {
			open = resolve;
		});
		mockBuildReview.mockImplementation(async () => {
			await gate;
			return null;
		});
		const first = runScheduledReview(message, appFor(), baseArgs.config);
		const second = runScheduledReview(message, appFor(), baseArgs.config);
		await new Promise((resolve) => setTimeout(resolve, 20));
		open();
		await Promise.all([first, second]);
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});

	it("warns when the claim could not be released because another run owns it", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		mockBuildReview.mockImplementation(async () => {
			kvStore.set(
				claimKey,
				JSON.stringify({ runId: "someone-else", startedAt: "2026-12-04" }),
			);
			return null;
		});
		await runScheduledReview(message, appFor(), baseArgs.config);
		expect(warn).toHaveBeenCalledWith(
			expect.stringMatching(
				/review claim was not released: not owned or already gone/,
			),
			expect.anything(),
		);
		expect(JSON.parse(kvStore.get(claimKey) as string).runId).toBe(
			"someone-else",
		);
		warn.mockRestore();
	});

	it("maybeSubmitReview claims under the runId it is given", async () => {
		let claim: string | undefined;
		mockBuildReview.mockImplementation(async () => {
			claim = kvStore.get(claimKey);
			return null;
		});
		const { app } = buildMockApp();
		await maybeSubmitReview({
			app,
			...baseArgs,
			pullRequest: { ...pr, head: { ...pr.head, sha: SHA } },
			runId: "01JGIVENRUNID000000000000C",
		});
		expect(JSON.parse(claim as string).runId).toBe(
			"01JGIVENRUNID000000000000C",
		);
	});

	async function openPullRequest(
		extra: { sender?: unknown; association?: string } = {
			sender: { login: "joe", type: "User" },
			association: "MEMBER",
		},
	) {
		const octokit = { request: vi.fn().mockResolvedValue({ data: pr }) };
		const app = getReviewerGitHubApp("claude");
		app.getInstallationOctokit = vi.fn().mockResolvedValue(octokit) as never;
		const payload = buildPullRequestPayload();
		await app.webhooks.receive({
			id: "9",
			name: "pull_request",
			payload: {
				...payload,
				action: "opened",
				installation: { id: 123 },
				sender: extra.sender,
				pull_request: {
					...payload.pull_request,
					head: { ...payload.pull_request.head, sha: SHA },
					author_association: extra.association,
				},
			},
		} as never);
	}

	it("the webhook publishes a ULID runId, the sender and the author association", async () => {
		mockScheduleReview.mockResolvedValue({ messageId: "m1" });
		await openPullRequest();
		const published = (
			mockScheduleReview.mock.calls[0] as unknown as [unknown, ReviewRunMessage]
		)[1];
		expect(published.runId).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(published.sender).toEqual({ login: "joe", type: "User" });
		expect(published.authorAssociation).toBe("MEMBER");
	});

	it("leaves sender and authorAssociation off the message when the payload has neither", async () => {
		mockScheduleReview.mockResolvedValue({ messageId: "m1" });
		await openPullRequest({});
		const published = (
			mockScheduleReview.mock.calls[0] as unknown as [unknown, ReviewRunMessage]
		)[1];
		expect("sender" in published).toBe(false);
		expect("authorAssociation" in published).toBe(false);
	});

	it("the inline fallback reviews under the same runId the webhook generated", async () => {
		let claim: string | undefined;
		mockBuildReview.mockImplementation(async () => {
			claim = kvStore.get(claimKey);
			return null;
		});
		await openPullRequest();
		const published = (
			mockScheduleReview.mock.calls[0] as unknown as [unknown, ReviewRunMessage]
		)[1];
		expect(JSON.parse(claim as string).runId).toBe(published.runId);
	});
});

describe("selectReviewDelayMs", () => {
	const loadConfig = async () =>
		(
			await vi.importActual<typeof import("./config.js")>("./config.js")
		).getConfig();
	const envKeys = [
		"GITHUB_APP_ID",
		"GITHUB_APP_PRIVATE_KEY",
		"GITHUB_WEBHOOK_SECRET",
		"REVIEW_DELAY_SECONDS",
		"REVIEW_RESYNC_DELAY_SECONDS",
	];
	const saved: Record<string, string | undefined> = {};
	beforeEach(() => {
		for (const k of envKeys) saved[k] = process.env[k];
		process.env.GITHUB_APP_ID = "1";
		process.env.GITHUB_APP_PRIVATE_KEY = "pem";
		process.env.GITHUB_WEBHOOK_SECRET = "secret";
		delete process.env.REVIEW_DELAY_SECONDS;
		delete process.env.REVIEW_RESYNC_DELAY_SECONDS;
	});
	afterEach(() => {
		for (const k of envKeys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	});

	it("is 0 for every pull_request action with default config", async () => {
		const config = await loadConfig();
		for (const action of [
			"opened",
			"reopened",
			"ready_for_review",
			"synchronize",
		]) {
			expect(selectReviewDelayMs(action, config)).toBe(0);
		}
	});

	it("honours REVIEW_DELAY_SECONDS=30 for opened and REVIEW_RESYNC_DELAY_SECONDS for synchronize", async () => {
		process.env.REVIEW_DELAY_SECONDS = "30";
		process.env.REVIEW_RESYNC_DELAY_SECONDS = "12";
		const config = await loadConfig();
		expect(selectReviewDelayMs("opened", config)).toBe(30_000);
		expect(selectReviewDelayMs("ready_for_review", config)).toBe(30_000);
		expect(selectReviewDelayMs("synchronize", config)).toBe(12_000);
	});
});

type ReviewContext = Parameters<typeof buildReview>[0];

describe("discard recording wiring", () => {
	const settled: Discard = {
		reason: "SUPPRESSED_SETTLED",
		code: null,
		disposition: "dropped",
		title: "Missing null check",
		path: "src/x.ts",
		line: 10,
		severity: "P2",
		skill: "code-reviewer.md",
		reviewer: "claude",
	};
	const improveOn = { ...baseArgs.config, improveEnabled: true };

	beforeEach(() => {
		kvStore.clear();
		mockCapturePostedReview
			.mockReset()
			.mockResolvedValue({ findings: 0, carrierCommentId: null });
	});
	afterEach(() => {
		vi.mocked(getDb)
			.mockReset()
			.mockImplementation(() => ({}) as never);
	});

	it("passes no recordDiscards when the corpus is off", async () => {
		const { app } = buildMockApp();
		mockBuildReview.mockReset().mockResolvedValue(null);

		await maybeSubmitReview({ app, ...baseArgs });

		const buildCall = mockBuildReview.mock.calls[0];
		assert(buildCall);
		const buildArgs = buildCall[0];
		assert(buildArgs);
		expect(buildArgs.recordDiscards).toBeUndefined();
	});

	it("records a settled-repeat discard in the corpus when it is on", async () => {
		const db = await createTestDb();
		vi.mocked(getDb).mockReturnValue(db);
		const { app } = buildMockApp();
		mockBuildReview
			.mockReset()
			.mockImplementation(async (ctx: ReviewContext) => {
				await ctx.recordDiscards?.([settled]);
				return null;
			});

		await maybeSubmitReview({ app, ...baseArgs, config: improveOn });

		const r = await db.execute(
			sql`select pr, review_sha, reason, skill from finding_discards`,
		);
		expect(r.rows).toEqual([
			{
				pr: baseArgs.pullNumber,
				review_sha: pr.head.sha,
				reason: "SUPPRESSED_SETTLED",
				skill: "code-reviewer.md",
			},
		]);
	});

	it("opens the corpus inside recordDiscards so a getDb throw rejects instead of failing the review", async () => {
		vi.mocked(getDb).mockImplementation(() => {
			throw new Error("DATABASE_URL is required");
		});
		const { app } = buildMockApp();
		let ctx: ReviewContext | undefined;
		mockBuildReview.mockReset().mockImplementation(async (c: ReviewContext) => {
			ctx = c;
			return null;
		});

		await maybeSubmitReview({ app, ...baseArgs, config: improveOn });

		expect(getDb).not.toHaveBeenCalled();
		const recording = ctx?.recordDiscards?.([settled]);
		expect(recording).toBeInstanceOf(Promise);
		await expect(recording).rejects.toThrow("DATABASE_URL is required");
	});
});

describe("carrier comment wiring", () => {
	const envKeys = [
		"GITHUB_APP_ID",
		"GITHUB_APP_PRIVATE_KEY",
		"GITHUB_WEBHOOK_SECRET",
		"IMPROVE_CARRIER_ENABLED",
	];
	const saved: Record<string, string | undefined> = {};
	beforeEach(() => {
		for (const k of envKeys) saved[k] = process.env[k];
		process.env.GITHUB_APP_ID = "1";
		process.env.GITHUB_APP_PRIVATE_KEY = "pem";
		process.env.GITHUB_WEBHOOK_SECRET = "secret";
		delete process.env.IMPROVE_CARRIER_ENABLED;
		mockCapturePostedReview
			.mockReset()
			.mockResolvedValue({ findings: 1, carrierCommentId: null });
		kvStore.clear();
	});
	afterEach(() => {
		for (const k of envKeys) {
			if (saved[k] === undefined) delete process.env[k];
			else process.env[k] = saved[k];
		}
	});

	async function submitWithRealCarrierConfig() {
		const actual =
			await vi.importActual<typeof import("./config.js")>("./config.js");
		const config = {
			...actual.getConfig(),
			feedbackEnabled: true,
			improveEnabled: true,
		};
		mockBuildReview.mockReset().mockResolvedValue({
			event: "COMMENT" as const,
			body: "b",
			comments: [{ path: "src/x.ts", line: 10, body: "c", side: "RIGHT" }],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			summary: "s",
			commentProvenance: new Map([
				["src/x.ts:10", { skills: ["code-reviewer.md"], title: "Bug" }],
			]),
		});
		const { app, request } = buildMockApp();
		request.mockImplementation(async (route: string) =>
			route.includes("/reviews") ? { data: { id: 55 } } : { data: {} },
		);
		await maybeSubmitReview({
			app,
			...baseArgs,
			force: true,
			pullNumber: 77,
			config,
		});
		return request;
	}

	it("does not ask capture to post the carrier, and creates no issue comment, by default", async () => {
		const request = await submitWithRealCarrierConfig();

		expect(mockCapturePostedReview).toHaveBeenCalledTimes(1);
		const captureCall = mockCapturePostedReview.mock.calls[0];
		assert(captureCall);
		expect(captureCall[0]?.postCarrier).toBe(false);
		const issueCommentPosts = request.mock.calls.filter(
			([route]) =>
				route === "POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
		);
		expect(issueCommentPosts).toEqual([]);
	});

	it("posts the carrier and registers it for reaction polling when IMPROVE_CARRIER_ENABLED=true", async () => {
		process.env.IMPROVE_CARRIER_ENABLED = "true";
		await submitWithRealCarrierConfig();

		const arg = mockCapturePostedReview.mock.calls[0]?.[0];
		expect(arg.postCarrier).toBe(true);
		expect(arg.onCarrier).toBeTypeOf("function");
	});
});

describe("issue_comment review commands with a repo command", () => {
	const SNAPSHOT_ENV = { ...process.env };
	const KEY =
		"-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7\n-----END PRIVATE KEY-----";

	async function sendComment(body: string, association = "OWNER") {
		const octokit = {
			request: vi.fn().mockResolvedValue({ data: pr }),
		};
		const app = getReviewerGitHubApp("claude");
		app.getInstallationOctokit = vi.fn().mockResolvedValue(octokit) as never;
		await app.webhooks.receive({
			id: "1",
			name: "issue_comment",
			payload: {
				action: "created",
				comment: { body, author_association: association },
				issue: { number: 1, pull_request: {} },
				repository: { owner: { login: "owner" }, name: "repo" },
				installation: { id: 123 },
			},
		} as never);
	}

	beforeEach(() => {
		kvStore.clear();
		Object.assign(process.env, {
			GITHUB_APP_ID: "123",
			GITHUB_APP_PRIVATE_KEY: KEY,
			GITHUB_WEBHOOK_SECRET: "secret",
			ANTHROPIC_API_KEY: "sk-ant",
		});
		mockBuildReview.mockReset().mockResolvedValue(null);
		mockFetchRepoConfig.mockReset().mockResolvedValue({});
	});
	afterEach(() => {
		for (const k of Object.keys(process.env))
			if (!(k in SNAPSHOT_ENV)) delete process.env[k];
		Object.assign(process.env, SNAPSHOT_ENV);
	});

	it("an issue_comment using the repo command triggers a review, and the deployment command does not when the repo sets another", async () => {
		mockFetchRepoConfig.mockResolvedValue({
			config: { version: 1, review: { command: "/lgtm" } },
		});

		await sendComment("/ai-review");
		expect(mockBuildReview).not.toHaveBeenCalled();

		await sendComment("/lgtm");
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});

	it("looks up the repo command without reading REVIEW.md", async () => {
		mockFetchRepoConfig.mockResolvedValue({
			config: { version: 1, review: { command: "/lgtm" } },
		});
		mockFetchReviewRules.mockClear();

		await sendComment("/ai-review");

		expect(mockFetchReviewRules).not.toHaveBeenCalled();
		expect(mockBuildReview).not.toHaveBeenCalled();
	});

	it("passes requestStartedAtMs from the issue_comment handler to buildReview", async () => {
		await sendComment("/ai-review");
		const arg = mockBuildReview.mock.calls[0]?.[0] as {
			requestStartedAtMs: number;
		};
		expect(typeof arg.requestStartedAtMs).toBe("number");
		expect(arg.requestStartedAtMs).toBeLessThanOrEqual(Date.now());
	});

	it("anchors requestStartedAtMs before the inline-fallback sleep on pull_request", async () => {
		vi.useFakeTimers();
		try {
			const pinned = new Date("2026-11-15T12:00:00Z");
			vi.setSystemTime(pinned);
			process.env.AI_REVIEW_REVIEW__DELAY_SECONDS = "30";
			mockScheduleReview.mockResolvedValue(null);
			const octokit = { request: vi.fn().mockResolvedValue({ data: pr }) };
			const app = getReviewerGitHubApp("claude");
			app.getInstallationOctokit = vi.fn().mockResolvedValue(octokit) as never;
			const received = app.webhooks.receive({
				id: "3",
				name: "pull_request",
				payload: {
					...buildPullRequestPayload(),
					action: "opened",
					installation: { id: 123 },
				},
			} as never);
			await vi.advanceTimersByTimeAsync(29_000);
			expect(mockBuildReview).not.toHaveBeenCalled();
			await vi.advanceTimersByTimeAsync(2_000);
			await received;
			expect(mockBuildReview).toHaveBeenCalledTimes(1);
			const arg = mockBuildReview.mock.calls[0]?.[0] as {
				requestStartedAtMs: number;
			};
			expect(arg.requestStartedAtMs).toBe(pinned.getTime());
			expect(Date.now()).toBeGreaterThan(pinned.getTime());
		} finally {
			vi.useRealTimers();
		}
	});

	it("the repo command matches only as a whole first token", async () => {
		mockFetchRepoConfig.mockResolvedValue({
			config: { version: 1, review: { command: "/lgtm" } },
		});
		await sendComment("/lgtmx please");
		expect(mockBuildReview).not.toHaveBeenCalled();
		await sendComment("/lgtm please look");
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});

	it("a repo-config fetch rejection falls back to the deployment command", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		mockFetchRepoConfig.mockRejectedValue(new Error("boom"));
		await sendComment("/ai-review");
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});

	it("an installation-token failure falls back to the deployment command", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const octokit = { request: vi.fn().mockResolvedValue({ data: pr }) };
		const app = getReviewerGitHubApp("claude");
		app.getInstallationOctokit = vi
			.fn()
			.mockRejectedValueOnce(new Error("token"))
			.mockResolvedValue(octokit) as never;
		await app.webhooks.receive({
			id: "2",
			name: "issue_comment",
			payload: {
				action: "created",
				comment: { body: "/ai-review", author_association: "OWNER" },
				issue: { number: 1, pull_request: {} },
				repository: { owner: { login: "owner" }, name: "repo" },
				installation: { id: 123 },
			},
		} as never);
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});

	it("does not fetch the repo config for an untrusted commenter or a non-command comment", async () => {
		await sendComment("just a comment");
		await sendComment("/ai-review", "NONE");
		expect(mockFetchRepoConfig).not.toHaveBeenCalled();
	});

	it("does not fetch the repo config when the reviewer is not enabled in the deployment config", async () => {
		const { app } = buildMockApp();
		await maybeSubmitReview({
			app,
			...baseArgs,
			config: { ...baseArgs.config, reviewer: "not-in-config" },
		});
		expect(mockFetchRepoConfig).not.toHaveBeenCalled();
	});

	it("the deployment command still works when the repo sets none", async () => {
		await sendComment("/ai-review");
		expect(mockBuildReview).toHaveBeenCalledTimes(1);
	});
});

describe("submitReviewDecision", () => {
	const POST_REVIEW = "POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews";
	const POST_COMMENT =
		"POST /repos/{owner}/{repo}/issues/{issue_number}/comments";
	const decision = (over: Record<string, unknown> = {}) =>
		({
			event: "COMMENT",
			body: "Review body.",
			summary: "s",
			comments: [{ path: "src/x.ts", line: 10, body: "c", side: "RIGHT" }],
			validLinesByPath: new Map(),
			metadata: DEFAULT_METADATA,
			...over,
		}) as never;
	const submitArgs = (
		octokit: unknown,
		config: Record<string, unknown> = {},
	) => ({
		octokit: octokit as never,
		owner: "o",
		repo: "r",
		pullNumber: 7,
		headSha: "sha",
		installationId: 5,
		config: {
			reviewCommentPrefix: "ai-review-bot",
			reviewer: "claude",
			feedbackEnabled: false,
			improveEnabled: false,
			improveCarrierEnabled: false,
			...config,
		} as never,
		markPosted: vi.fn(),
	});
	const recordingOctokit = (
		handler: (route: string) => unknown = () => ({ data: {} }),
	) => {
		const request = vi.fn(async (route: string, _params?: unknown) => {
			if (route === POST_REVIEW) return { data: { id: 55 } };
			return handler(route);
		});
		return { request, paginate: vi.fn(async () => []) };
	};
	const routesOf = (octokit: { request: ReturnType<typeof vi.fn> }) =>
		octokit.request.mock.calls.map(([route]) => route);

	beforeEach(() => {
		vi.mocked(persistPostedComments).mockClear();
	});

	afterEach(() => {
		vi.useRealTimers();
		vi.restoreAllMocks();
	});

	it("keeps the claim when a post-POST step throws uncaught and the fallback comment also fails", async () => {
		kvStore.clear();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { app, request } = buildMockApp();
		request.mockImplementation(async (route: string) => {
			if (route === POST_REVIEW) return { data: { id: 55 } };
			if (route === POST_COMMENT) throw new Error("comment POST failed");
			return { data: [] };
		});
		const review = {
			event: "COMMENT" as const,
			body: "Review body.",
			comments: [{ path: "src/x.ts", line: 10, body: "c", side: "RIGHT" }],
			metadata: DEFAULT_METADATA,
		};
		Object.defineProperty(review, "commentProvenance", {
			get() {
				throw new Error("provenance read failed");
			},
		});
		mockBuildReview.mockReset().mockResolvedValue(review);

		await expect(
			maybeSubmitReview({
				app,
				...baseArgs,
				config: { ...baseArgs.config, feedbackEnabled: true },
			}),
		).rejects.toThrow("provenance read failed");

		const routes = request.mock.calls.map(([route]) => route);
		expect(routes).toContain(POST_REVIEW);
		expect(routes).toContain(POST_COMMENT);
		const claimKey = `review-claim:${legacyProviderOf(baseArgs.config.reviewer)}:${baseArgs.owner}/${baseArgs.repo}#${baseArgs.pullNumber}@${pr.head.sha}`;
		expect(kvStore.has(claimKey)).toBe(true);
	});

	it("posts the rate-limit marker and reset time, and posts nothing when that comment exists", async () => {
		const marker = rateLimitCommentMarker("anthropic");
		const posted: string[] = [];
		const octokit = recordingOctokit((route) => {
			if (route === POST_COMMENT) return { data: {} };
			return { data: [] };
		});
		octokit.request.mockImplementation(
			async (route: string, params?: unknown) => {
				if (route === POST_COMMENT)
					posted.push((params as { body: string }).body);
				return { data: [] };
			},
		);
		const limited = decision({
			event: "RATE_LIMITED",
			comments: [],
			rateLimitResetAt: "2026-06-09T07:21:30Z",
		});

		const first = await submitReviewDecision(submitArgs(octokit), limited);

		expect(first).toEqual({ status: "rate_limited" });
		expect(posted).toHaveLength(1);
		expect(posted[0]).toContain(marker);
		expect(posted[0]).toContain("resets at 2026-06-09T07:21:30Z");

		const existing = recordingOctokit();
		existing.request.mockImplementation(async (route: string) =>
			route === "GET /repos/{owner}/{repo}/issues/{issue_number}/comments"
				? { data: [{ body: posted[0] }] }
				: { data: {} },
		);

		const second = await submitReviewDecision(submitArgs(existing), limited);

		expect(second).toEqual({ status: "rate_limited" });
		expect(routesOf(existing)).not.toContain(POST_COMMENT);
	});

	it("returns skipped for an unexpected event without posting", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const octokit = recordingOctokit();

		const outcome = await submitReviewDecision(
			submitArgs(octokit),
			decision({ event: "DISMISS" }),
		);

		expect(outcome).toEqual({
			status: "skipped",
			reason: "unexpected review event: DISMISS",
		});
		expect(routesOf(octokit)).toEqual([]);
		expect(error).toHaveBeenCalled();
	});

	it("swallows a stale-thread resolution failure and still reports posted", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const octokit = recordingOctokit();

		const outcome = await submitReviewDecision(
			submitArgs(octokit),
			decision({ resolvedFindings: [{ path: "src/x.ts", title: "Bug" }] }),
		);

		expect(outcome).toEqual({ status: "posted", event: "COMMENT" });
		expect(error).toHaveBeenCalledWith(
			"failed to resolve stale threads",
			expect.anything(),
		);
	});

	it("rethrows the POST error when the fallback comment also fails", async () => {
		vi.useFakeTimers();
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const octokit = recordingOctokit();
		octokit.request.mockImplementation(async (route: string) => {
			if (route === POST_REVIEW) throw new Error("review POST failed");
			if (route === POST_COMMENT) throw new Error("comment POST failed");
			return { data: [] };
		});

		const promise = submitReviewDecision(submitArgs(octokit), decision());
		const assertion = expect(promise).rejects.toThrow("review POST failed");
		await vi.runAllTimersAsync();
		await assertion;
		expect(routesOf(octokit)).toContain(POST_COMMENT);
		const routes = routesOf(octokit);
		expect(routes.lastIndexOf(POST_REVIEW)).toBeLessThan(
			routes.indexOf(POST_COMMENT),
		);
	});

	it("drops the cached KV client on a persistence error and still reports posted", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.mocked(persistPostedComments).mockRejectedValueOnce(
			new Error("kv down"),
		);
		const octokit = recordingOctokit();
		const withProvenance = decision({
			commentProvenance: new Map([
				["src/x.ts:10", { skills: ["x"], title: "t" }],
			]),
		});
		const config = { feedbackEnabled: true };

		const first = await submitReviewDecision(
			submitArgs(octokit, config),
			withProvenance,
		);
		const createdAfterFailure = vi.mocked(createUpstashKv).mock.calls.length;
		await submitReviewDecision(submitArgs(octokit, config), withProvenance);

		expect(first).toEqual({ status: "posted", event: "COMMENT" });
		expect(persistPostedComments).toHaveBeenCalledTimes(2);
		expect(vi.mocked(createUpstashKv).mock.calls.length).toBe(
			createdAfterFailure + 1,
		);
	});
});

describe("fallback comment size", () => {
	it("keeps the fallback comment under GitHub's limit with many long inline findings", async () => {
		const { buildFallbackCommentBody } = await import("./github-app.js");
		const comments = Array.from({ length: 100 }, (_, i) => ({
			path: `src/f${i}.ts`,
			line: i + 1,
			body: "y".repeat(9000),
			severity: "P1" as const,
		}));
		const body = buildFallbackCommentBody(
			{ body: "summary", comments } as never,
			new Error("boom"),
			"AI",
		);
		expect(body.length).toBeLessThan(60000);
		expect(body).toMatch(/\d+ more inline comments? omitted/);
	});

	it("truncates a review body that alone would pass the limit", async () => {
		const { buildFallbackCommentBody } = await import("./github-app.js");
		const body = buildFallbackCommentBody(
			{ body: "s".repeat(70000), comments: [] } as never,
			new Error("boom"),
			"AI",
		);
		expect(body.length).toBeLessThan(65000);
		expect(body).toContain("(truncated)");
	});

	it("keeps the whole comment under the limit when the review body is large too, and marks a truncated finding", async () => {
		const { buildFallbackCommentBody } = await import("./github-app.js");
		const body = buildFallbackCommentBody(
			{
				body: "s".repeat(30000),
				comments: [
					{ path: "a.ts", line: 1, body: "z".repeat(9000), severity: "P1" },
					...Array.from({ length: 40 }, (_, i) => ({
						path: `b${i}.ts`,
						line: 1,
						body: "q".repeat(2900),
						severity: "P1" as const,
					})),
				],
			} as never,
			new Error("e".repeat(5000)),
			"AI",
		);
		expect(body.length).toBeLessThan(65000);
		expect(body).toContain("(truncated)");
	});
});
