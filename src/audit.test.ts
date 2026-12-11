import assert from "node:assert/strict";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./review.js", async (orig) => {
	const actual = await orig<typeof import("./review.js")>();
	return { ...actual, runAgent: vi.fn() };
});
vi.mock("./prompt.js", () => ({
	buildAuditUserMessage: vi.fn(() => "USER_MSG"),
	buildAgentSystemPrompt: vi.fn(() => "SYS"),
	buildUserMessage: vi.fn(() => "U"),
}));
vi.mock("./sources.js", async (orig) => {
	const actual = await orig<typeof import("./sources.js")>();
	return { ...actual, collectFilesFromLocal: vi.fn() };
});
vi.mock("node:fs/promises", () => ({
	writeFile: vi.fn(),
	mkdir: vi.fn(),
	readFile: vi.fn(),
}));
vi.mock("./audit-pr.js", () => ({
	ensureOrphanBase: vi.fn(),
	createHeadBranch: vi.fn(),
	openDraftPr: vi.fn(async () => ({ number: 7, url: "U7" })),
	postProviderReview: vi.fn(),
	makeReady: vi.fn(),
}));

import { runAuditPass } from "./audit.js";
import type { Provider } from "./auth.js";
import { toGateFinding } from "./gate/report.js";
import { buildAuditUserMessage } from "./prompt.js";
import { runAgent, TIER1_SKILLS } from "./review.js";
import type { ModelSelection } from "./router.js";
import { buildModelReview } from "./testing.js";

const selection: ModelSelection = {
	provider: "anthropic",
	model: "test-model",
};

describe("runAuditPass failed-attempt cost", () => {
	it("counts usage from error outcomes and logs one record per agent", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "error",
			failure: {
				class: "output_truncated",
				retryable: false,
				errorName: "AI_NoObjectGeneratedError",
			},
			usage: { promptTokens: 100, completionTokens: 7 },
			durationMs: 5,
			message: "x",
		});
		const { usage } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(usage.promptTokens).toBe(100 * TIER1_SKILLS.length);
		expect(usage.completionTokens).toBe(7 * TIER1_SKILLS.length);
		expect(log.mock.calls.filter((c) => c[0] === "agent outcome")).toHaveLength(
			TIER1_SKILLS.length,
		);
		log.mockRestore();
		errSpy.mockRestore();
	});
});

describe("runAuditPass extended usage", () => {
	const okReview = buildModelReview({
		event: "COMMENT",
		general_findings: [],
		inline_comments: [],
	});

	it("sums cached and reasoning tokens into usageBySkill and usage", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const mock = runAgent as ReturnType<typeof vi.fn>;
		mock.mockReset();
		mock.mockResolvedValue({
			status: "ok",
			review: okReview,
			usage: {
				promptTokens: 10,
				completionTokens: 2,
				cachedInputTokens: 6,
				reasoningTokens: 1,
			},
		});
		const { usage, usageBySkill } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		const skillNames = TIER1_SKILLS.map((s) =>
			s.replace(/^.*\//, "").replace(/\.md$/, ""),
		);
		expect(Object.keys(usageBySkill).sort()).toEqual([...skillNames].sort());
		for (const name of skillNames)
			expect(usageBySkill[name]).toEqual({
				promptTokens: 10,
				completionTokens: 2,
				cachedInputTokens: 6,
				reasoningTokens: 1,
			});
		expect(usage.cachedInputTokens).toBe(6 * TIER1_SKILLS.length);
		expect(usage.reasoningTokens).toBe(TIER1_SKILLS.length);
		log.mockRestore();
	});

	it("leaves the extended fields absent when no agent reports them", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const mock = runAgent as ReturnType<typeof vi.fn>;
		mock.mockReset();
		mock.mockResolvedValue({
			status: "ok",
			review: okReview,
			usage: { promptTokens: 10, completionTokens: 2 },
		});
		const { usage, usageBySkill } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(usage).toEqual({
			promptTokens: 10 * TIER1_SKILLS.length,
			completionTokens: 2 * TIER1_SKILLS.length,
		});
		expect(usageBySkill["code-reviewer"]).toEqual({
			promptTokens: 10,
			completionTokens: 2,
		});
		log.mockRestore();
	});
});

describe("runAuditPass usageBySkill", () => {
	it("has one entry per skill and sums to the pass total, including failed agents", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		const mock = runAgent as ReturnType<typeof vi.fn>;
		mock.mockReset();
		mock.mockResolvedValueOnce({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 10, completionTokens: 1 },
		});
		mock.mockResolvedValueOnce({
			status: "error",
			failure: { class: "unknown", retryable: false, errorName: "Error" },
			usage: { promptTokens: 20, completionTokens: 2 },
			durationMs: 1,
		});
		mock.mockResolvedValue({
			status: "error",
			failure: { class: "unknown", retryable: false, errorName: "Error" },
			durationMs: 1,
		});
		const { usage, usageBySkill } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(Object.keys(usageBySkill)).toHaveLength(2);
		expect(usageBySkill["code-reviewer"]).toEqual({
			promptTokens: 10,
			completionTokens: 1,
		});
		const sum = Object.values(usageBySkill).reduce(
			(a, u) => ({
				promptTokens: a.promptTokens + u.promptTokens,
				completionTokens: a.completionTokens + u.completionTokens,
			}),
			{ promptTokens: 0, completionTokens: 0 },
		);
		expect(sum).toEqual(usage);
		expect(usage).toEqual({ promptTokens: 30, completionTokens: 3 });
		log.mockRestore();
		errSpy.mockRestore();
	});
});

describe("runAuditPass", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("runs every Tier-1 skill and merges into one ModelReview", async () => {
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [
					{
						title: "F",
						body: "b",
						severity: "P3",
						category: "style",
						confidence: 0.8,
						evidence: "See diff.",
						suppressible: true,
					},
				],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});

		const { review: merged } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});

		expect(runAgent).toHaveBeenCalledTimes(TIER1_SKILLS.length);
		expect(merged.general_findings).toHaveLength(1); // deduped by title
	});

	// Before this test, a batch where every agent threw returned the exact same
	// shape as a batch that genuinely found nothing — callers had no way to
	// tell "clean audit" from "the audit never ran" apart from re-reading logs.
	it("returns empty review when every agent fails, and reports zero successes so callers can tell failure from a clean result", async () => {
		const errorSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "error",
			failure: { class: "unknown", retryable: false, errorName: "Error" },
			durationMs: 1,
		});
		const {
			review: merged,
			agentsSucceeded,
			agentsAttempted,
		} = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(merged.general_findings).toHaveLength(0);
		expect(merged.inline_comments).toHaveLength(0);
		expect(agentsSucceeded).toBe(0);
		expect(agentsAttempted).toBe(TIER1_SKILLS.length);
		expect(errorSpy).toHaveBeenCalledWith(
			expect.stringContaining("every agent failed"),
		);
		errorSpy.mockRestore();
	});

	it("returns one agentReviews entry per successful agent keyed by skill basename", async () => {
		const failing = TIER1_SKILLS[1];
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(
			async (skill: string) =>
				skill === failing
					? {
							status: "error",
							failure: { class: "unknown", retryable: false, errorName: "E" },
							durationMs: 1,
						}
					: {
							status: "ok",
							review: buildModelReview({
								event: "COMMENT",
								general_findings: [
									{
										title: `from ${skill}`,
										body: "b",
										severity: "P3",
										category: "style",
										confidence: 0.8,
										evidence: "e",
										suppressible: true,
									},
								],
								inline_comments: [],
							}),
							usage: { promptTokens: 1, completionTokens: 1 },
						},
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { agentReviews } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		const base = (p: string) => (p.split("/").pop() ?? p).replace(/\.md$/, "");
		expect(agentReviews.map((a) => a.skill)).toEqual(
			TIER1_SKILLS.filter((s) => s !== failing).map(base),
		);
		for (const a of agentReviews) {
			const full = TIER1_SKILLS.find((t) => base(t) === a.skill);
			expect(a.review.general_findings[0]?.title).toBe(`from ${full}`);
		}
	});

	it("accumulates agentReviews across batches without duplicates", async () => {
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(
			async (skill: string) => ({
				status: "ok",
				review: buildModelReview({
					event: "COMMENT",
					general_findings: [
						{
							title: `from ${skill}`,
							body: "b",
							severity: "P3",
							category: "style",
							confidence: 0.8,
							evidence: "e",
							suppressible: true,
						},
					],
					inline_comments: [],
				}),
				usage: { promptTokens: 1, completionTokens: 1 },
			}),
		);
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { agentReviews } = await runAuditPass({
			files: [
				{ path: "huge1.ts", content: "x".repeat(100 * 1024) },
				{ path: "huge2.ts", content: "y".repeat(100 * 1024) },
			],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(agentReviews).toHaveLength(TIER1_SKILLS.length * 2);
		const perSkill = new Map<string, number>();
		for (const a of agentReviews) {
			perSkill.set(a.skill, (perSkill.get(a.skill) ?? 0) + 1);
			expect(a.review.general_findings[0]?.title).toMatch(/^from /);
		}
		expect([...perSkill.values()].every((n) => n === 2)).toBe(true);
	});

	it("splits files across batches when content exceeds BATCH_BYTES", async () => {
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const largeFiles = [
			{ path: "huge1.ts", content: "x".repeat(100 * 1024) },
			{ path: "huge2.ts", content: "y".repeat(100 * 1024) },
		];
		await runAuditPass({
			files: largeFiles,
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		// 2 batches × TIER1_SKILLS agents each
		expect(runAgent).toHaveBeenCalledTimes(TIER1_SKILLS.length * 2);
	});
});

describe("writeArtifacts", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	// The rethrow used to interpolate only `error.message`, discarding the
	// original error's type/stack — a disk-full ENOSPC and a permissions
	// EACCES both collapsed into an identical opaque string.
	it("preserves the original error as `cause` when a write fails", async () => {
		const fs = await import("node:fs/promises");
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		const original = Object.assign(new Error("ENOSPC"), { code: "ENOSPC" });
		(fs.writeFile as ReturnType<typeof vi.fn>).mockRejectedValue(original);

		const { writeArtifacts } = await import("./audit.js");
		await expect(
			writeArtifacts({
				outDir: ".ai-review",
				perProvider: [],
				markdown: "# report",
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining("Failed to write audit artifacts"),
			cause: original,
		});
	});
});

describe("formatAuditJson", () => {
	it("emits untruncated {meta, review} with full inline bodies", async () => {
		const { formatAuditJson } = await import("./audit.js");
		const longBody = "x".repeat(500);
		const review = buildModelReview({
			event: "REQUEST_CHANGES",
			general_findings: [],
			inline_comments: [
				{
					title: "T",
					body: longBody,
					path: "a.ts",
					line: 3,
					start_line: null,
					suggestion: null,
					severity: "P2",
					category: "style",
					confidence: 0.8,
					evidence: "See diff.",
					suppressible: true,
				},
			],
		});
		const json = JSON.parse(
			formatAuditJson({
				review,
				meta: {
					owner: "o",
					repo: "r",
					ref: "local",
					provider: "anthropic",
					model: "m",
					fileCount: 1,
				},
			}),
		);
		expect(json.meta.provider).toBe("anthropic");
		expect(json.review.inline_comments[0].body).toHaveLength(500); // untruncated
	});
});

describe("runLocalAudit (dry-run)", () => {
	it("runs both providers and writes one artifact per provider", async () => {
		// Mock sources.collectFilesFromLocal
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);

		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});

		const fs = await import("node:fs/promises");
		const writeSpy = fs.writeFile as ReturnType<typeof vi.fn>;
		const mkdirSpy = fs.mkdir as ReturnType<typeof vi.fn>;
		writeSpy.mockResolvedValue(undefined);
		mkdirSpy.mockResolvedValue(undefined);

		const { runLocalAudit } = await import("./audit.js");
		const result = await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: true,
		});

		expect(result.providers.map((p) => p.provider).sort()).toEqual([
			"anthropic",
			"openai",
		]);
		expect(writeSpy).toHaveBeenCalled(); // audit-anthropic.json, audit-openai.json, audit.md
		expect(result.pr).toBeUndefined();
	});

	// Before this test, an audit where every agent call failed (bad/expired
	// API key, provider outage) still wrote clean-looking empty artifacts and
	// returned normally — indistinguishable from "the codebase has zero
	// findings". It must fail loudly instead of writing a false-clean result.
	it("throws instead of writing a false-clean result when every agent fails across both providers", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "error",
			failure: { class: "unknown", retryable: false, errorName: "Error" },
			durationMs: 1,
		});

		const fs = await import("node:fs/promises");
		const writeSpy = fs.writeFile as ReturnType<typeof vi.fn>;
		writeSpy.mockResolvedValue(undefined);
		writeSpy.mockClear();
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const { runLocalAudit } = await import("./audit.js");
		await expect(
			runLocalAudit({
				cwd: "/repo",
				mode: "changed",
				outDir: ".ai-review",
				dryRun: true,
			}),
		).rejects.toThrow(/No review agent completed successfully/);
		expect(writeSpy).not.toHaveBeenCalled();
	});
});

describe("runLocalAudit (PR path)", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("opens a PR and returns its number/url when findings exist", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [
					{
						title: "T",
						body: "b",
						path: "a.ts",
						line: 1,
						start_line: null,
						suggestion: null,
						severity: "P2",
						category: "style",
						confidence: 0.8,
						evidence: "See diff.",
						suppressible: true,
					},
				],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const octokit = {
			request: vi.fn(async () => ({ data: { object: { sha: "HEAD_SHA" } } })),
		};

		const { runLocalAudit } = await import("./audit.js");
		const result = await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: false,
			resolvePr: async () => ({
				octokit: octokit as never,
				owner: "o",
				repo: "r",
				baseBranch: "main",
				postAs: [
					{ provider: "anthropic", prefix: "ai-review-bot" },
					{ provider: "openai", prefix: "codex-review-bot" },
				],
			}),
		});
		expect(result.pr).toBe(7);
		expect(result.url).toBe("U7");

		const auditPr = await import("./audit-pr.js");
		expect(auditPr.ensureOrphanBase).toHaveBeenCalled();
		expect(auditPr.createHeadBranch).toHaveBeenCalled();
		expect(auditPr.openDraftPr).toHaveBeenCalled();
		expect(auditPr.postProviderReview).toHaveBeenCalledTimes(2); // one per provider in postAs
	});

	it("falls back to artifacts only when branch creation 403s", async () => {
		const auditPr = await import("./audit-pr.js");
		(
			auditPr.createHeadBranch as ReturnType<typeof vi.fn>
		).mockRejectedValueOnce(
			Object.assign(new Error("no perms"), { status: 403 }),
		);
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "REQUEST_CHANGES",
				general_findings: [
					{
						title: "F",
						body: "b",
						severity: "P1",
						category: "style",
						confidence: 0.8,
						evidence: "See diff.",
						suppressible: true,
					},
				],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const octokit = {
			request: vi.fn(async () => ({ data: [] })),
		};

		const { runLocalAudit } = await import("./audit.js");
		const result = await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: false,
			resolvePr: async () => ({
				octokit: octokit as never,
				owner: "o",
				repo: "r",
				baseBranch: "main",
				postAs: [],
			}),
		});
		expect(result.pr).toBeUndefined(); // degraded; artifacts still written
	});

	it("propagates non-403 errors instead of falling back", async () => {
		const auditPr = await import("./audit-pr.js");
		(
			auditPr.createHeadBranch as ReturnType<typeof vi.fn>
		).mockRejectedValueOnce(Object.assign(new Error("boom"), { status: 500 }));
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "REQUEST_CHANGES",
				general_findings: [
					{
						title: "F",
						body: "b",
						severity: "P1",
						category: "style",
						confidence: 0.8,
						evidence: "See diff.",
						suppressible: true,
					},
				],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const octokit = {
			request: vi.fn(async () => ({ data: [] })),
		};

		const { runLocalAudit } = await import("./audit.js");
		await expect(
			runLocalAudit({
				cwd: "/repo",
				mode: "changed",
				outDir: ".ai-review",
				dryRun: false,
				resolvePr: async () => ({
					octokit: octokit as never,
					owner: "o",
					repo: "r",
					baseBranch: "main",
					postAs: [],
				}),
			}),
		).rejects.toThrow();
	});
});

describe("runLocalReview", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("authenticates both providers, runs Tier-1, merges, and writes one report", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "REQUEST_CHANGES",
				general_findings: [
					{
						title: "Bug",
						body: "b",
						severity: "P1",
						category: "style",
						confidence: 0.8,
						evidence: "See diff.",
						suppressible: true,
					},
				],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		const writeSpy = fs.writeFile as ReturnType<typeof vi.fn>;
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		writeSpy.mockResolvedValue(undefined);

		const resolveAuthFor = vi.fn(async (provider: Provider) => ({
			mode: "api-key" as const,
			provider,
			apiKey: "k",
		}));

		const { runLocalReview } = await import("./audit.js");
		const result = await runLocalReview({
			cwd: "/repo",
			scope: { kind: "changed" },
			docsDir: "docs/code-reviews",
			slug: "my-review",
			title: "My Review",
			owner: "o",
			repo: "r",
			remote: "https://github.com/o/r",
			now: () => 1_700_000_000_000,
			resolveAuthFor,
		});

		expect([...result.providersRun].sort()).toEqual(["anthropic", "openai"]);
		expect(result.filesReviewed).toBe(1);
		expect(result.merged.event).toBe("REQUEST_CHANGES");
		expect(resolveAuthFor).toHaveBeenCalledTimes(2);
		// 2023-11-14 is the UTC date for the injected timestamp.
		expect(result.path).toBe("docs/code-reviews/2023-11-14-my-review-01.md");
		// The report is written exactly once (not once per provider).
		expect(writeSpy).toHaveBeenCalledTimes(1);
		expect(writeSpy.mock.calls[0]?.[1]).toContain('title: "My Review"');
	});

	it("logs the run once with the report path when a mistake log is injected", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		const append = vi.fn();
		const mistakes = { runId: "r1", path: "/nowhere", append };
		const { runLocalReview } = await import("./audit.js");
		const result = await runLocalReview({
			cwd: "/repo",
			scope: { kind: "changed" },
			docsDir: "docs/code-reviews",
			slug: "s",
			title: "T",
			owner: "o",
			repo: "r",
			remote: "https://github.com/o/r",
			now: () => 1_700_000_000_000,
			resolveAuthFor: async (provider: Provider) => ({
				mode: "api-key" as const,
				provider,
				apiKey: "k",
			}),
			mistakes,
			headSha: "deadbeef",
		});
		const runs = append.mock.calls
			.map((c) => c[0])
			.filter((r) => r.type === "run");
		expect(runs).toHaveLength(1);
		expect(runs[0]).toMatchObject({
			headSha: "deadbeef",
			reportPath: result.path,
		});
	});

	it("does not fail the review when the mistake log throws", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		const warn = vi.spyOn(console, "error").mockImplementation(() => {});
		const mistakes = {
			runId: "r1",
			path: "/nowhere",
			append: () => {
				throw new Error("boom");
			},
		};
		const { runLocalReview } = await import("./audit.js");
		await expect(
			runLocalReview({
				cwd: "/repo",
				scope: { kind: "changed" },
				docsDir: "docs/code-reviews",
				slug: "s",
				title: "T",
				owner: "o",
				repo: "r",
				remote: "https://github.com/o/r",
				resolveAuthFor: async (provider: Provider) => ({
					mode: "api-key" as const,
					provider,
					apiKey: "k",
				}),
				mistakes,
				headSha: "x",
			}),
		).resolves.toMatchObject({ filesReviewed: 1 });
		expect(warn).toHaveBeenCalledWith(expect.stringContaining("boom"));
		warn.mockRestore();
	});

	// `ai-review review` resolves real per-provider auth (API key or OAuth) via
	// resolveAuthFor before routing. GPT-5.6 is confirmed available on both
	// backends, so an OAuth-authenticated openai run must resolve to the same
	// model as an API-key run — this locks in that the auth mode no longer
	// changes model selection (it used to, back when gpt-5.1 was OAuth-rejected).
	it("routes openai to the same model whether resolveAuthFor resolves oauth or api-key", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const fsWrite = fs.writeFile as ReturnType<typeof vi.fn>;
		const { runLocalReview } = await import("./audit.js");

		const openaiModelsPassedToRunAgent = () => [
			...new Set(
				(runAgent as ReturnType<typeof vi.fn>).mock.calls
					.map((call) => call[2] as { provider: string; model: string })
					.filter((selection) => selection.provider === "openai")
					.map((selection) => selection.model),
			),
		];

		const runWithOpenaiMode = async (mode: "oauth" | "api-key") => {
			fsWrite.mockClear();
			(runAgent as ReturnType<typeof vi.fn>).mockClear();
			const resolveAuthFor = vi.fn(async (provider: Provider) =>
				provider === "openai"
					? mode === "oauth"
						? {
								mode: "oauth" as const,
								provider,
								token: "tok",
								baseURL: "https://api.example.test",
								headers: {},
								fetch: vi.fn() as unknown as typeof fetch,
							}
						: { mode: "api-key" as const, provider, apiKey: "k" }
					: { mode: "api-key" as const, provider, apiKey: "k" },
			);
			const result = await runLocalReview({
				cwd: "/repo",
				scope: { kind: "changed" },
				docsDir: "docs/code-reviews",
				slug: "s",
				title: "T",
				owner: "o",
				repo: "r",
				remote: "https://github.com/o/r",
				now: () => 1_700_000_000_000,
				resolveAuthFor,
			});
			expect([...result.providersRun].sort()).toEqual(["anthropic", "openai"]);
			return fsWrite.mock.calls[0]?.[1] as string;
		};

		const oauthReport = await runWithOpenaiMode("oauth");
		expect(oauthReport).toContain("gpt-6.1-sol");
		expect(openaiModelsPassedToRunAgent()).toEqual(["gpt-6.1-sol"]);

		const apiKeyReport = await runWithOpenaiMode("api-key");
		expect(apiKeyReport).toContain("gpt-6.1-sol");
		expect(openaiModelsPassedToRunAgent()).toEqual(["gpt-6.1-sol"]);
	});

	it("throws when no provider can be authenticated", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);

		const { runLocalReview } = await import("./audit.js");
		await expect(
			runLocalReview({
				cwd: "/repo",
				scope: { kind: "changed" },
				docsDir: "docs/code-reviews",
				slug: "s",
				title: "T",
				owner: "o",
				repo: "r",
				remote: "https://github.com/o/r",
				now: () => 1_700_000_000_000,
				resolveAuthFor: async () => {
					throw new Error("no creds");
				},
			}),
		).rejects.toThrow(/No provider could be authenticated/);
	});

	// Distinct from the auth-failure case above: both providers authenticate
	// fine, but every agent call itself fails (schema errors, provider
	// outage). Before this test, that produced a "report" with zero findings
	// and no signal that nothing actually ran.
	it("throws when both providers authenticate but every agent call fails", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "error",
			failure: { class: "unknown", retryable: false, errorName: "Error" },
			durationMs: 1,
		});
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const resolveAuthFor = vi.fn(async (provider: Provider) => ({
			mode: "api-key" as const,
			provider,
			apiKey: "k",
		}));

		const { runLocalReview } = await import("./audit.js");
		await expect(
			runLocalReview({
				cwd: "/repo",
				scope: { kind: "changed" },
				docsDir: "docs/code-reviews",
				slug: "s",
				title: "T",
				owner: "o",
				repo: "r",
				remote: "https://github.com/o/r",
				now: () => 1_700_000_000_000,
				resolveAuthFor,
			}),
		).rejects.toThrow(/Every review agent failed/);
	});

	// Distinct from the all-agents-failed case above: a legitimate empty
	// scope (clean branch, doc-only change) authenticates fine and attempts
	// zero agents — that must not be misreported as "every agent failed"
	// (a 0/0 error), which is what an unguarded `totalAgentsSucceeded === 0`
	// check would do.
	it("does not throw when the scope has no files to review", async () => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([]);
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		(fs.mkdir as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);

		const resolveAuthFor = vi.fn(async (provider: Provider) => ({
			mode: "api-key" as const,
			provider,
			apiKey: "k",
		}));

		const { runLocalReview } = await import("./audit.js");
		const result = await runLocalReview({
			cwd: "/repo",
			scope: { kind: "changed" },
			docsDir: "docs/code-reviews",
			slug: "s",
			title: "T",
			owner: "o",
			repo: "r",
			remote: "https://github.com/o/r",
			now: () => 1_700_000_000_000,
			resolveAuthFor,
		});

		expect(result.filesReviewed).toBe(0);
		expect(runAgent).not.toHaveBeenCalled();
	});
});

describe("runReviewPasses", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("runReviewPasses returns the merged review and agent counts without writing a report", async () => {
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const fs = await import("node:fs/promises");
		const { runReviewPasses } = await import("./audit.js");
		const result = await runReviewPasses({
			files: [{ path: "a.ts", content: "x" }],
			meta: { owner: "o", repo: "r", ref: "working-tree" },
			resolveAuthFor: async (provider: Provider) => ({
				mode: "api-key" as const,
				provider,
				apiKey: "k",
			}),
		});

		expect(result.merged.event).toBe("COMMENT");
		expect(result.agentsAttempted).toBeGreaterThan(0);
		expect(result.agentsSucceeded).toBe(result.agentsAttempted);
		expect([...result.providersRun].sort()).toEqual(["anthropic", "openai"]);
		expect(result.models).toHaveLength(2);
		expect(fs.writeFile).not.toHaveBeenCalled();
		expect(fs.mkdir).not.toHaveBeenCalled();
	});

	it("runReviewPasses reports attempted and succeeded agents per provider", async () => {
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(
			async (
				_skill: string,
				_msg: string,
				_selection: unknown,
				_extra: string,
				opts: { auth: { provider: Provider } },
			) =>
				opts.auth.provider === "openai"
					? {
							status: "error",
							failure: {
								class: "refused",
								retryable: false,
								errorName: "Refused",
							},
							usage: { promptTokens: 0, completionTokens: 0 },
						}
					: {
							status: "ok",
							review: buildModelReview(),
							usage: { promptTokens: 1, completionTokens: 1 },
						},
		);
		const { runReviewPasses } = await import("./audit.js");
		const result = await runReviewPasses({
			files: [{ path: "a.ts", content: "x" }],
			meta: { owner: "o", repo: "r", ref: "range" },
			resolveAuthFor: async (provider: Provider) => ({
				mode: "api-key" as const,
				provider,
				apiKey: "k",
			}),
		});

		const n = TIER1_SKILLS.length;
		expect(result.providerStats).toEqual([
			{ provider: "anthropic", attempted: n, succeeded: n },
			{ provider: "openai", attempted: n, succeeded: 0 },
		]);
		expect(result.agentsAttempted).toBe(2 * n);
		expect(result.agentsSucceeded).toBe(n);
		expect([...result.providersRun].sort()).toEqual(["anthropic", "openai"]);
	});

	it("returns agentReviews tagged with provider and model across both providers", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview(),
			usage: { promptTokens: 1, completionTokens: 1 },
		});
		const { runReviewPasses } = await import("./audit.js");
		const result = await runReviewPasses({
			files: [{ path: "a.ts", content: "x" }],
			meta: { owner: "o", repo: "r", ref: "range" },
			resolveAuthFor: async (provider: Provider) => ({
				mode: "api-key" as const,
				provider,
				apiKey: "k",
			}),
		});
		const got = result.agentReviews ?? [];
		expect(got).toHaveLength(2 * TIER1_SKILLS.length);
		for (const [i, provider] of result.providersRun.entries()) {
			const mine = got.filter((a) => a.provider === provider);
			expect(mine).toHaveLength(TIER1_SKILLS.length);
			expect(new Set(mine.map((a) => a.model))).toEqual(
				new Set([result.models[i]]),
			);
		}
	});
});

describe("runAuditPass advisory skills", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("caps a quality-skill P1 to an advisory P2 that is not a gate error", async () => {
		const finding = {
			title: "Module mixes concerns",
			body: "b",
			severity: "P1" as const,
			category: "architecture" as const,
			confidence: 0.9,
			evidence: "See diff.",
			suppressible: false,
		};
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(
			async (skill: string) => ({
				status: "ok",
				review: buildModelReview(
					skill.endsWith("code-review-and-quality.md")
						? {
								event: "REQUEST_CHANGES",
								general_findings: [finding],
								inline_comments: [],
							}
						: { event: "COMMENT", general_findings: [], inline_comments: [] },
				),
				usage: { promptTokens: 1, completionTokens: 1 },
			}),
		);
		const { review } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		const [f] = review.general_findings;
		assert(f);
		expect(f.severity).toBe("P2");
		expect((f as { advisory?: true }).advisory).toBe(true);
		expect(review.event).toBe("COMMENT");
		const gate = toGateFinding({
			id: "x",
			round: 0,
			path: null,
			line: null,
			severity: f.severity,
			title: f.title,
			status: "open",
			decidedBy: null,
			reason: null,
			evidence: [],
		});
		expect(gate.severity).not.toBe("error");
	});
});

describe("runAuditPass diff model section", () => {
	const run = (diffModelSection?: string) =>
		runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
			...(diffModelSection === undefined ? {} : { diffModelSection }),
		});

	beforeEach(() => {
		vi.mocked(buildAuditUserMessage).mockClear();
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview(),
			usage: { promptTokens: 1, completionTokens: 1 },
			durationMs: 1,
		});
	});

	it("forwards the section to the audit message builder", async () => {
		await run("SECTION");
		expect(vi.mocked(buildAuditUserMessage).mock.calls[0]?.[0]).toMatchObject({
			diffModelSection: "SECTION",
		});
	});

	it("leaves the audit message input unchanged without a section", async () => {
		await run();
		expect(
			vi.mocked(buildAuditUserMessage).mock.calls[0]?.[0],
		).not.toHaveProperty("diffModelSection");
	});
});

describe("runAuditPass agent runs", () => {
	it("returns the agent_run event of every agent that ran the tool loop", async () => {
		const event = {
			skillPath: "skills/code-reviewer.md",
			steps: 2,
			modelMs: [1],
			toolMs: [1],
			calls: {},
			findings: 0,
			cited: 0,
			unverified: 0,
		};
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue({
			status: "ok",
			review: buildModelReview({
				event: "COMMENT",
				general_findings: [],
				inline_comments: [],
			}),
			usage: { promptTokens: 1, completionTokens: 1 },
			durationMs: 1,
			agentRun: event,
		});
		const { agentRuns } = await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(agentRuns).toHaveLength(TIER1_SKILLS.length);
		expect(agentRuns[0]).toEqual(event);
	});
});

describe("runAuditPass tool deadline", () => {
	it("hands every agent in every wave the same review-wide deadline", async () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => {});
		const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.stubEnv("AGENT_CONCURRENCY", "1");
		const mock = runAgent as ReturnType<typeof vi.fn>;
		mock.mockReset();
		const seen: (number | undefined)[] = [];
		mock.mockImplementation(
			async (
				_s: string,
				_m: string,
				_sel: unknown,
				_e: string,
				options: { deadline?: { atMs: number } },
			) => {
				seen.push(options.deadline?.atMs);
				await new Promise((r) => setTimeout(r, 5));
				return {
					status: "ok",
					review: buildModelReview({
						event: "COMMENT",
						general_findings: [],
						inline_comments: [],
					}),
					usage: { promptTokens: 1, completionTokens: 1 },
				};
			},
		);
		await runAuditPass({
			files: [{ path: "a.ts", content: "x" }],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
			tools: {} as never,
		});
		expect(seen.length).toBeGreaterThan(1);
		expect(seen[0]).toBeTypeOf("number");
		expect(new Set(seen).size).toBe(1);
		vi.unstubAllEnvs();
		log.mockRestore();
		errSpy.mockRestore();
	});
});

const okAgent = (severity: "P0" | "P1" | "P2" | "P3" = "P1") => ({
	status: "ok" as const,
	review: buildModelReview({
		event: "COMMENT",
		general_findings: [
			{
				title: "F",
				body: "b",
				severity,
				category: "style",
				confidence: 0.8,
				evidence: "See diff.",
				suppressible: true,
			},
		],
		inline_comments: [],
	}),
	usage: { promptTokens: 1, completionTokens: 1 },
});

const failedAgent = {
	status: "error" as const,
	failure: { class: "unknown", retryable: false, errorName: "Error" },
	durationMs: 1,
};

describe("audit severity badges", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it.each([
		["P0", "🔴"],
		["P1", "🟠"],
		["P2", "🟡"],
		["P3", "🟢"],
	] as const)("renders the %s badge for a general finding in the audit markdown", async (severity, emoji) => {
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue(okAgent(severity));
		const fs = await import("node:fs/promises");
		const writeSpy = fs.writeFile as ReturnType<typeof vi.fn>;
		writeSpy.mockResolvedValue(undefined);

		const { runLocalAudit } = await import("./audit.js");
		await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: true,
		});

		const markdown = writeSpy.mock.calls
			.filter(([file]) => String(file).endsWith("audit.md"))
			.map(([, body]) => String(body))[0];
		expect(markdown).toContain(`${emoji} **${severity}**`);
		expect(markdown).not.toContain(`[${severity}]`);
	});
});

describe("runAuditPass partially failed batches", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("returns the paths of batches where every agent failed", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		let call = 0;
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(async () =>
			call++ < TIER1_SKILLS.length ? okAgent() : failedAgent,
		);
		const big = "x".repeat(100 * 1024);
		const result = await runAuditPass({
			files: [
				{ path: "a.ts", content: big },
				{ path: "b.ts", content: big },
			],
			selection,
			extraInstructions: "",
			meta: { owner: "o", repo: "r", ref: "local" },
		});
		expect(result.agentsSucceeded).toBeGreaterThan(0);
		expect(result.failedFiles).toEqual(["b.ts"]);
	});
});

describe("runLocalAudit partially failed batches", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("keeps the report and lists the failed batch under Not audited", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { collectFilesFromLocal } = await import("./sources.js");
		const big = "x".repeat(100 * 1024);
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: big },
			{ path: "b.ts", content: big },
		]);
		let call = 0;
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(async () =>
			call++ % (TIER1_SKILLS.length * 2) < TIER1_SKILLS.length
				? okAgent()
				: failedAgent,
		);
		const fs = await import("node:fs/promises");
		const writeSpy = fs.writeFile as ReturnType<typeof vi.fn>;
		writeSpy.mockResolvedValue(undefined);

		const { runLocalAudit } = await import("./audit.js");
		const result = await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: true,
		});

		expect(result.providers).toHaveLength(2);
		const markdown = writeSpy.mock.calls
			.filter(([file]) => String(file).endsWith("audit.md"))
			.map(([, body]) => String(body))[0];
		expect(markdown).toContain("### Not audited");
		expect(markdown).toContain("`b.ts`");
		expect(markdown).not.toContain("`a.ts`");
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("b.ts"));
	});
});

describe("runLocalAudit coverage across providers", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("does not list a file as not audited when the other provider reviewed it", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { collectFilesFromLocal } = await import("./sources.js");
		const big = "x".repeat(100 * 1024);
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: big },
			{ path: "b.ts", content: big },
		]);
		let call = 0;
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(async () => {
			const n = call++;
			const firstProviderSecondBatch =
				n >= TIER1_SKILLS.length && n < TIER1_SKILLS.length * 2;
			return firstProviderSecondBatch ? failedAgent : okAgent();
		});
		const fs = await import("node:fs/promises");
		const writeSpy = fs.writeFile as ReturnType<typeof vi.fn>;
		writeSpy.mockResolvedValue(undefined);

		const { runLocalAudit } = await import("./audit.js");
		await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: true,
		});

		const markdown = writeSpy.mock.calls
			.filter(([file]) => String(file).endsWith("audit.md"))
			.map(([, body]) => String(body))[0];
		expect(markdown).not.toContain("### Not audited");
		expect(warnSpy).not.toHaveBeenCalledWith(expect.stringContaining("b.ts"));
	});
});

describe("runLocalAudit issue fallback", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("warns with the error when the issue fallback fails after a 403", async () => {
		const auditPr = await import("./audit-pr.js");
		(
			auditPr.createHeadBranch as ReturnType<typeof vi.fn>
		).mockRejectedValueOnce(
			Object.assign(new Error("no perms"), { status: 403 }),
		);
		const { collectFilesFromLocal } = await import("./sources.js");
		(collectFilesFromLocal as ReturnType<typeof vi.fn>).mockResolvedValue([
			{ path: "a.ts", content: "x" },
		]);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue(okAgent());
		const fs = await import("node:fs/promises");
		(fs.writeFile as ReturnType<typeof vi.fn>).mockResolvedValue(undefined);
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		const octokit = {
			request: vi.fn(async () => {
				throw new Error("issues rate limited");
			}),
		};

		const { runLocalAudit } = await import("./audit.js");
		const result = await runLocalAudit({
			cwd: "/repo",
			mode: "changed",
			outDir: ".ai-review",
			dryRun: false,
			resolvePr: async () => ({
				octokit: octokit as never,
				owner: "o",
				repo: "r",
				baseBranch: "main",
				postAs: [],
			}),
		});

		expect(result.pr).toBeUndefined();
		expect(warnSpy).toHaveBeenCalledWith(
			expect.stringContaining("issues rate limited"),
		);
		expect(warnSpy).toHaveBeenCalledWith(expect.stringContaining("o/r"));
	});
});

type FetchOutcome = { data: unknown } | Error;

const b64 = (text: string) => ({
	data: { encoding: "base64", content: Buffer.from(text).toString("base64") },
});

const makeRepoApp = (
	paths: string[],
	fetchFor: (path: string) => FetchOutcome,
) => {
	const request = vi.fn(
		async (route: string, params: { path?: string } = {}) => {
			if (route.startsWith("GET /repos/{owner}/{repo}/installation"))
				return { data: { id: 1 } };
			if (route.includes("/git/trees/"))
				return {
					data: {
						truncated: false,
						tree: paths.map((path) => ({ type: "blob", path })),
					},
				};
			if (route.includes("/contents/")) {
				const outcome = fetchFor(params.path as string);
				if (outcome instanceof Error) throw outcome;
				return outcome;
			}
			throw new Error(`unexpected ${route}`);
		},
	);
	return {
		octokit: { request },
		getInstallationOctokit: async () => ({ request }),
	};
};

const cleanAgent = {
	status: "ok" as const,
	review: buildModelReview({
		event: "COMMENT",
		general_findings: [],
		inline_comments: [],
	}),
	usage: { promptTokens: 1, completionTokens: 1 },
};

describe("auditRepo file fetch failures", () => {
	beforeEach(() => {
		vi.clearAllMocks();
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	const run = async (app: unknown, dryRun = false) => {
		const { auditRepo } = await import("./audit.js");
		return auditRepo({
			app: app as never,
			owner: "o",
			repo: "r",
			ref: "main",
			dryRun,
		});
	};

	it("throws with the first rejection reason when every content fetch fails", async () => {
		const app = makeRepoApp(["a.ts", "b.ts"], () => new Error("rate limited"));
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await expect(run(app)).rejects.toThrow(/Could not fetch any.*rate limited/);
		expect(logSpy).not.toHaveBeenCalledWith("No findings.");
	});

	it("does not claim a clean audit when only some content fetches fail", async () => {
		const app = makeRepoApp(["a.ts", "b.ts"], (path) =>
			path === "a.ts" ? new Error("boom") : b64("x"),
		);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue(cleanAgent);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		await run(app);

		expect(logSpy).not.toHaveBeenCalledWith("No findings.");
		const output = [...logSpy.mock.calls, ...warnSpy.mock.calls]
			.flat()
			.join("\n");
		expect(output).toContain("a.ts");
		expect(output).toContain("boom");
	});

	it("puts Not audited and the unfetched path in the dry-run report", async () => {
		const app = makeRepoApp(["a.ts", "b.ts"], (path) =>
			path === "a.ts" ? new Error("boom") : b64("x"),
		);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue(okAgent());
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await run(app, true);

		const output = logSpy.mock.calls.flat().join("\n");
		expect(output).toContain("### Not audited");
		expect(output).toContain("`a.ts`");
	});

	it("keeps the report and lists the files of a batch where every agent failed", async () => {
		const big = "x".repeat(100 * 1024);
		const app = makeRepoApp(["a.ts", "b.ts"], () => b64(big));
		let call = 0;
		(runAgent as ReturnType<typeof vi.fn>).mockImplementation(async () =>
			call++ < TIER1_SKILLS.length ? okAgent() : failedAgent,
		);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await run(app, true);

		const output = logSpy.mock.calls.flat().join("\n");
		expect(output).toContain("### Findings");
		expect(output).toContain("### Not audited");
		expect(output).toContain("`b.ts`");
		expect(output).not.toContain("- `a.ts`");
	});

	it("reports empty and oversized files as skipped, not as fetch failures", async () => {
		const app = makeRepoApp(["empty.ts", "huge.ts"], (path) =>
			path === "empty.ts"
				? { data: { encoding: "base64", content: "" } }
				: { data: { encoding: "none", content: "" } },
		);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue(cleanAgent);
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});

		await expect(run(app)).resolves.toBeUndefined();

		const output = [...logSpy.mock.calls, ...warnSpy.mock.calls]
			.flat()
			.join("\n");
		expect(output).toContain("skipped (empty or too large)");
		expect(output).toContain("huge.ts");
		expect(output).not.toContain("Could not fetch");
	});

	it("strips backticks and newlines from hostile paths in the report", async () => {
		const hostile = "evil`\n## injected.ts";
		const app = makeRepoApp([hostile, "b.ts"], (path) =>
			path === hostile ? new Error("boom") : b64("x"),
		);
		(runAgent as ReturnType<typeof vi.fn>).mockResolvedValue(okAgent());
		const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "warn").mockImplementation(() => {});

		await run(app, true);

		const output = logSpy.mock.calls.flat().join("\n");
		expect(output).toContain("- `evil## injected.ts`");
		expect(output).not.toContain("\n## injected.ts");
	});

	it("caps long path lists at 50 entries", async () => {
		const paths = Array.from({ length: 60 }, (_, i) => `f${i}.ts`);
		const app = makeRepoApp(paths, () => new Error("boom"));
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});

		await expect(run(app)).rejects.toThrow();

		const output = warnSpy.mock.calls.flat().join("\n");
		expect(output).toContain("and 10 more");
		expect(output).not.toContain("f59.ts");
	});
});
