import { describe, expect, it } from "vitest";
import {
	FindingsFileSchema,
	JobInputSchema,
	JobStatusSchema,
} from "./protocol.js";
import { stagePricing, stageSource } from "./stage-fixture.js";
import { toAgentStageInput } from "./stage-input.js";

describe("JobStatus", () => {
	it("accepts the three states", () => {
		for (const state of ["running", "done", "failed"]) {
			expect(
				JobStatusSchema.safeParse({
					state,
					startedAt: "2026-01-01T00:00:00.000Z",
					updatedAt: "2026-01-01T00:00:01.000Z",
				}).success,
			).toBe(true);
		}
	});

	it("rejects an unknown state", () => {
		expect(
			JobStatusSchema.safeParse({
				state: "approved",
				startedAt: "2026-01-01T00:00:00.000Z",
				updatedAt: "2026-01-01T00:00:00.000Z",
			}).success,
		).toBe(false);
	});
});

describe("FindingsFile", () => {
	it("strips fields it does not define", () => {
		const parsed = FindingsFileSchema.parse({
			findings: [],
			run: { model: "m", agents: [], usageByModel: {} },
			event: "APPROVE",
		});

		expect(parsed).not.toHaveProperty("event");
	});
});

describe("JobInput", () => {
	it("rejects a run id that could escape the jobs directory", () => {
		const base = validInput();

		expect(JobInputSchema.safeParse({ ...base, runId: "../x" }).success).toBe(
			false,
		);
		expect(
			JobInputSchema.safeParse({ ...base, runId: "01J-abc" }).success,
		).toBe(true);
	});

	it.each([
		"https://user:pw@github.com/o/r.git",
		"https://token@github.com/o/r.git",
	])("rejects a repo url carrying credentials %s", (url) => {
		const parsed = JobInputSchema.safeParse({
			version: 1,
			runId: "r1",
			pr: { number: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40) },
			repo: { id: 1, url, defaultBranch: "main" },
			toolEnv: { home: "/h", root: "/r", path: "/usr/bin" },
			budgets: { jobMs: 1000 },
			stage: { files: [], pricing: {} },
		});

		expect(parsed.success).toBe(false);
	});
});

const validInput = () => ({
	version: 1,
	runId: "r1",
	pr: {
		number: 1,
		headSha: "a".repeat(40),
		baseSha: "b".repeat(64),
		trusted: true,
	},
	repo: { id: 1, url: "https://github.com/o/r.git", defaultBranch: "main" },
	toolEnv: { home: "/h", root: "/r", path: "/usr/bin" },
	budgets: { jobMs: 1000 },
	stage: JSON.parse(
		JSON.stringify(toAgentStageInput(stageSource, stagePricing)),
	) as Record<string, unknown>,
});

describe("JobInput boundary", () => {
	it("accepts a real stage and a 64-character base sha", () => {
		expect(JobInputSchema.safeParse(validInput()).success).toBe(true);
	});

	it.each([
		["41 hex characters", "a".repeat(41)],
		["50 hex characters", "a".repeat(50)],
		["39 hex characters", "a".repeat(39)],
		["uppercase", "A".repeat(40)],
	])("rejects a head sha of %s", (_name, headSha) => {
		const input = validInput();
		input.pr.headSha = headSha;

		expect(JobInputSchema.safeParse(input).success).toBe(false);
	});

	it.each([
		"not-a-url",
		"",
		"https://user:pw@github.com/o/r.git",
		"https://token@github.com/o/r.git",
	])("returns a failed result, never throws, for repo url %j", (url) => {
		const input = validInput();
		input.repo.url = url;

		const result = JobInputSchema.safeParse(input);

		expect(result.success).toBe(false);
	});

	it.each([
		["a missing owner", (s: Record<string, unknown>) => delete s.owner],
		[
			"files that are not an array",
			(s: Record<string, unknown>) => {
				s.files = "x";
			},
		],
		[
			"a file with no filename",
			(s: Record<string, unknown>) => {
				s.files = [{ status: "added" }];
			},
		],
		[
			"resolvedKeys that are a string",
			(s: Record<string, unknown>) => {
				s.resolvedKeys = "abc";
			},
		],
		[
			"a selection with an unknown provider",
			(s: Record<string, unknown>) => {
				s.selection = { provider: "nope", model: "m" };
			},
		],
		[
			"a wrongly typed pullNumber",
			(s: Record<string, unknown>) => {
				s.pullNumber = "7";
			},
		],
		[
			"an unknown routed tier",
			(s: Record<string, unknown>) => {
				s.routedTier = "huge";
			},
		],
		[
			"a ledger snapshot with a bad entry",
			(s: Record<string, unknown>) => {
				s.ledgerSnapshot = { ledger: [{ id: 1 }], warm: true, reviewIds: [] };
			},
		],
		[
			"a scope that is not a scope note",
			(s: Record<string, unknown>) => {
				s.scope = "whatever";
			},
		],
		[
			"repo overrides with a bad severity",
			(s: Record<string, unknown>) => {
				s.repoOverrides = {
					reviewerDisabled: false,
					disabledSkills: [],
					repoDisabledSkills: [],
					extraSensitivePatterns: [],
					minSeverity: "P9",
					ignoredKeys: [],
				};
			},
		],
		[
			"pricing entries that are not numbers",
			(s: Record<string, unknown>) => {
				s.pricing = { m: { input: "x" } };
			},
		],
	])("rejects a stage with %s", (_name, damage) => {
		const input = validInput();
		damage(input.stage);

		expect(JobInputSchema.safeParse(input).success).toBe(false);
	});

	it.each([
		["missing", undefined],
		["false", false],
	])("refuses a pr whose trusted flag is %s", (_name, trusted) => {
		const input = validInput();
		input.pr = { ...input.pr, trusted } as typeof input.pr;

		expect(JobInputSchema.safeParse(input).success).toBe(false);
	});
});
