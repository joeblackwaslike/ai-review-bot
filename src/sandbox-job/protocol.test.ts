import { describe, expect, it } from "vitest";
import {
	FindingsFileSchema,
	JobInputSchema,
	JobStatusSchema,
} from "./protocol.js";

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
		const base = {
			version: 1,
			runId: "../x",
			pr: { number: 1, headSha: "a".repeat(40), baseSha: "b".repeat(40) },
			repo: { id: 1, url: "https://github.com/o/r.git", defaultBranch: "main" },
			toolEnv: { home: "/h", root: "/r", path: "/usr/bin" },
			budgets: { jobMs: 1000 },
			stage: {},
		};

		expect(JobInputSchema.safeParse(base).success).toBe(false);
		expect(
			JobInputSchema.safeParse({ ...base, runId: "01J-abc" }).success,
		).toBe(true);
	});
});
