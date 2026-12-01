import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { clearPriceTable, setPriceTable } from "../../pricing.js";
import { makeFixtureRepo } from "../../reviewer-tools/fixture-repo.js";
import type { ToolEnv } from "../../reviewer-tools/tool-set.js";
import { REVIEWER_TUNING } from "../../reviewer-tuning.js";
import { buildPullFile, SIMPLE_PATCH } from "../../testing.js";
import { freezeFixture } from "../frozen.js";
import type { StrategyInput } from "../strategy.js";
import { makeFixture } from "../testkit.js";
import { selectionFor, strategyA } from "./a.js";
import {
	strategyToolLoop,
	TOOL_LOOP_AGENTS_PER_ROUND,
	toolEnvForCheckout,
} from "./tool-loop.js";

const mockRunAuditPass = vi.hoisted(() => vi.fn());
const unpricedUsage = vi.hoisted(() => new Set<object>());
vi.mock("../../audit.js", () => ({ runAuditPass: mockRunAuditPass }));
vi.mock("../../models.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../models.js")>();
	return {
		...actual,
		computeAggregateCost: (usage: object, model: string) =>
			unpricedUsage.has(usage)
				? undefined
				: actual.computeAggregateCost(usage as never, model),
	};
});
vi.mock("../../auth.js", () => ({
	resolveAnthropicAuth: vi.fn(async () => ({})),
	resolveOpenAIAuth: vi.fn(async () => ({})),
}));

const fixture = makeFixture([["c1"]]);

const inputFor = (checkout: StrategyInput["checkout"]): StrategyInput => ({
	fixture: freezeFixture(fixture, 0),
	round: fixture.rounds[0] as StrategyInput["round"],
	diff: "x".repeat(4000),
	files: [buildPullFile("src/a.ts", SIMPLE_PATCH)],
	approximateDiff: false,
	checkout,
	history: { ledger: { entries: [] } as never },
	budget: { maxUsd: 100, maxWallMs: 600_000 },
	signal: new AbortController().signal,
});

const agentRun = {
	skillPath: "skills/code-reviewer.md",
	steps: 2,
	modelMs: [1],
	toolMs: [1],
	calls: {},
	retries: 0,
	findings: 1,
	cited: 1,
	unverified: 0,
};

afterEach(() => {
	unpricedUsage.clear();
	clearPriceTable();
	REVIEWER_TUNING.toolLoop = false;
	mockRunAuditPass.mockReset();
	vi.restoreAllMocks();
});

const passResult = () => ({
	review: { event: "COMMENT", general_findings: [], inline_comments: [] },
	usage: { promptTokens: 1, completionTokens: 1 },
	agentsSucceeded: 1,
	agentsAttempted: 1,
	agentReviews: [],
	usageBySkill: {},
	agentRuns: [agentRun],
});

describe("strategyToolLoop", () => {
	it("is named tool-loop, needs a checkout and prices above strategy a", () => {
		const input = inputFor(null);
		expect(strategyToolLoop.name).toBe("tool-loop");
		expect(strategyToolLoop.needsCheckout).toBe(true);
		expect(strategyToolLoop.version).toMatch(/^[0-9a-f]{12}$/);
		const withTools = strategyToolLoop.estimateCost(input);
		const diffOnly = strategyA.estimateCost(input);
		expect(withTools).toBeGreaterThan(diffOnly as number);
	});

	it("refuses to run without a checkout", async () => {
		await expect(strategyToolLoop.run(inputFor(null))).rejects.toThrow(
			/needs a checkout/,
		);
	});

	it("runs the audit pass with the tool loop on and tools over the checkout, then restores the flag", async () => {
		const repo = await makeFixtureRepo(
			{ "src/a.ts": "base\n", "keep.ts": "keep\n" },
			{ second: { "src/a.ts": "head\n" } },
		);
		let seen: { toolLoop: boolean; tools?: ToolEnv } | undefined;
		let headText: unknown;
		let baseRoot: string | undefined;
		let baseText: string | undefined;
		mockRunAuditPass.mockImplementation(async (opts: { tools?: ToolEnv }) => {
			seen = { toolLoop: REVIEWER_TUNING.toolLoop, tools: opts.tools };
			headText = await opts.tools?.blobs.read("head", "src/a.ts");
			const base = await opts.tools?.ws.baseRoot();
			baseRoot = typeof base === "string" ? base : undefined;
			if (baseRoot)
				baseText = await readFile(join(baseRoot, "src/a.ts"), "utf8");
			return passResult();
		});

		const result = await strategyToolLoop.run(
			inputFor({
				path: repo.dir,
				baseSha: repo.baseSha,
				headSha: repo.headSha,
			}),
		);

		expect(seen?.toolLoop).toBe(true);
		expect(seen?.tools?.ws.headRoot).toBe(repo.dir);
		expect(headText).toMatchObject({ kind: "text", text: "head\n" });
		expect(baseRoot).toBeDefined();
		expect(baseText).toBe("base\n");
		expect(REVIEWER_TUNING.toolLoop).toBe(false);
		expect(result.agentRuns).toEqual([agentRun]);
		await expect(access(baseRoot as string)).rejects.toThrow();
	});

	it("restores the tool loop flag when the audit pass throws", async () => {
		const repo = await makeFixtureRepo({ "a.ts": "x\n" });
		mockRunAuditPass.mockRejectedValue(new Error("boom"));
		await expect(
			strategyToolLoop.run(
				inputFor({
					path: repo.dir,
					baseSha: repo.baseSha,
					headSha: repo.headSha,
				}),
			),
		).rejects.toThrow("boom");
		expect(REVIEWER_TUNING.toolLoop).toBe(false);
	});

	it("budgets one batch of the tier 1 agents, the skill prompts, and the agent deadline plus a minute per round", () => {
		const input = inputFor(null);
		const empty = { ...input, diff: "" };
		expect(TOOL_LOOP_AGENTS_PER_ROUND).toBe(5);
		expect(strategyToolLoop.maxWallMs).toBe(660_000);
		expect(strategyToolLoop.estimateCost(empty)).toBeGreaterThan(0);
		const perChar =
			(strategyToolLoop.estimateCost(inputFor(null)) as number) -
			(strategyToolLoop.estimateCost(empty) as number);
		expect(perChar).toBeGreaterThan(0);
		expect(strategyToolLoop.notice).toContain("lexical symbols only");
	});

	it("prices a finished round from its usage", () => {
		const usage = {
			"code-reviewer": { promptTokens: 1_000_000, completionTokens: 0 },
		};
		const cost = strategyToolLoop.actualCostUsd?.(inputFor(null), usage);
		expect(cost).toBeGreaterThan(0);
	});

	it("sums the cost of every priced agent entry", () => {
		const one = { promptTokens: 1_000_000, completionTokens: 0 };
		const single = strategyToolLoop.actualCostUsd?.(inputFor(null), {
			a: one,
		}) as number;
		const double = strategyToolLoop.actualCostUsd?.(inputFor(null), {
			a: one,
			b: { ...one },
		});
		expect(double).toBeCloseTo(single * 2);
	});

	it("prices summed loop usage at the base rate instead of a per-request tier", () => {
		const model = selectionFor(inputFor(null)).model;
		setPriceTable({
			[model]: {
				input: 1,
				cachedInput: 1,
				output: 0,
				tiers: [
					{ minPromptTokens: 200_000, input: 10, cachedInput: 10, output: 0 },
				],
			},
		});
		const cost = strategyToolLoop.actualCostUsd?.(inputFor(null), {
			a: { promptTokens: 1_000_000, completionTokens: 0 },
		});
		expect(cost).toBeCloseTo(1);
	});

	it("treats a round that reported no usage as unpriced", () => {
		expect(
			strategyToolLoop.actualCostUsd?.(inputFor(null), {}),
		).toBeUndefined();
	});

	it("treats a round with one unpriced agent entry as unpriced", () => {
		const priced = { promptTokens: 1000, completionTokens: 10 };
		const unpriced = { promptTokens: 1000, completionTokens: 10 };
		unpricedUsage.add(unpriced);
		expect(
			strategyToolLoop.actualCostUsd?.(inputFor(null), { priced, unpriced }),
		).toBeUndefined();
	});

	it("marks the result when the round signal had fired", async () => {
		const repo = await makeFixtureRepo({ "a.ts": "x\n" });
		mockRunAuditPass.mockResolvedValue(passResult());
		const controller = new AbortController();
		controller.abort();
		const result = await strategyToolLoop.run({
			...inputFor({
				path: repo.dir,
				baseSha: repo.baseSha,
				headSha: repo.headSha,
			}),
			signal: controller.signal,
		});
		expect(result.toolsAborted).toBe(true);
	});
});

describe("toolEnvForCheckout", () => {
	it("marks the workspace untrusted because the checkout holds untrusted PR code", () => {
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		expect(env.ws.trusted).toBe(false);
	});

	it("logs each tool error code so a replay run records why calls failed", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		env.onToolError?.({ tool: "read_file", error: "tool_failed", detail: "x" });
		expect(log).toHaveBeenCalledWith("tool_error", {
			tool: "read_file",
			error: "tool_failed",
			detail: "x",
		});
	});
});
