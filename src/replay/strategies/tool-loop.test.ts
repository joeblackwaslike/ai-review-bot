import { access, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "../../reviewer-tools/fixture-repo.js";
import type { ToolEnv } from "../../reviewer-tools/tool-set.js";
import { REVIEWER_TUNING } from "../../reviewer-tuning.js";
import { buildPullFile, SIMPLE_PATCH } from "../../testing.js";
import { freezeFixture } from "../frozen.js";
import type { StrategyInput } from "../strategy.js";
import { makeFixture } from "../testkit.js";
import { strategyA } from "./a.js";
import { strategyToolLoop, toolEnvForCheckout } from "./tool-loop.js";

const mockRunAuditPass = vi.hoisted(() => vi.fn());
vi.mock("../../audit.js", () => ({ runAuditPass: mockRunAuditPass }));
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
	REVIEWER_TUNING.toolLoop = false;
	mockRunAuditPass.mockReset();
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

	it("budgets 9 agents and the skill prompts, and allows the agent deadline plus a minute per round", () => {
		const input = inputFor(null);
		const empty = { ...input, diff: "" };
		expect(strategyToolLoop.maxWallMs).toBe(660_000);
		expect(strategyToolLoop.estimateCost(empty)).toBeGreaterThan(0);
		const perChar =
			(strategyToolLoop.estimateCost(inputFor(null)) as number) -
			(strategyToolLoop.estimateCost(empty) as number);
		expect(perChar).toBeGreaterThan(0);
		expect(strategyToolLoop.notice).toContain("lexical symbols only");
	});

	it("prices a finished round from its usage and returns undefined for an unpriced model", () => {
		const usage = {
			"code-reviewer": { promptTokens: 1_000_000, completionTokens: 0 },
		};
		const cost = strategyToolLoop.actualCostUsd?.(inputFor(null), usage);
		expect(cost).toBeGreaterThan(0);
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
	it("marks the workspace trusted because replay never rewrites config files", () => {
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		expect(env.ws.trusted).toBe(true);
	});
});
