import { describe, expect, it } from "vitest";
import type { AgentStageContext } from "../review.js";
import { stagePricing, stageSource } from "./stage-fixture.js";
import {
	AgentStageInputSchema,
	rebuildAgentStageContext,
	toAgentStageInput,
} from "./stage-input.js";

const source = stageSource;
const pricing = stagePricing;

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

	it("accepts only a non-negative integer rejected-glob count", () => {
		const withCount = (count: number) => {
			const wire = JSON.parse(
				JSON.stringify(toAgentStageInput(source, pricing)),
			) as { repoOverrides: Record<string, unknown> };
			wire.repoOverrides.ignorePathsRejected = count;
			return AgentStageInputSchema.safeParse(wire).success;
		};
		expect(withCount(0)).toBe(true);
		expect(withCount(3)).toBe(true);
		expect(withCount(-1)).toBe(false);
		expect(withCount(1.5)).toBe(false);
	});

	describe("review rules bounds", () => {
		const wireWith = (reviewRules: unknown) => {
			const wire = JSON.parse(
				JSON.stringify(toAgentStageInput(source, pricing)),
			) as { repoOverrides: Record<string, unknown> };
			wire.repoOverrides.reviewRules = reviewRules;
			return AgentStageInputSchema.safeParse(wire).success;
		};
		const ruleFile = (text: string) => ({
			path: "REVIEW.md",
			dir: "",
			text,
			truncated: false,
		});

		it("accepts rules within bounds", () => {
			expect(
				wireWith({ files: [ruleFile("x".repeat(32_000))], notes: [] }),
			).toBe(true);
		});

		it("rejects oversize text, too many files, too many or long notes", () => {
			expect(
				wireWith({ files: [ruleFile("x".repeat(32_001))], notes: [] }),
			).toBe(false);
			expect(
				wireWith({
					files: Array.from({ length: 22 }, () => ruleFile("x")),
					notes: [],
				}),
			).toBe(false);
			expect(
				wireWith({ files: [], notes: Array.from({ length: 31 }, () => "n") }),
			).toBe(false);
			expect(wireWith({ files: [], notes: ["n".repeat(301)] })).toBe(false);
		});
	});
});
