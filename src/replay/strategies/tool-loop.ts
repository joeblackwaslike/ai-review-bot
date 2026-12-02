import { createHash } from "node:crypto";
import { computeAggregateCost, computeRepeatedCost } from "../../models.js";
import { TIER1_SKILLS } from "../../review.js";
import { toolEnvForCheckout } from "../../reviewer-tools/checkout-env.js";
import { AGENT_DEADLINE_MS } from "../../reviewer-tools/loop.js";
import { REVIEWER_TUNING } from "../../reviewer-tuning.js";
import type { ReviewStrategy, StrategyInput } from "../strategy.js";
import {
	CHARS_PER_TOKEN,
	EXPECTED_COMPLETION_TOKENS,
	readSkillFile,
	runAuditStrategy,
	selectionFor,
	strategyA,
} from "./a.js";

/** Assumed growth of each agent's input once tool results accumulate over the loop; see docs/replay/tool-loop-cost-estimate.md. */
export const TOOL_LOOP_INPUT_FACTOR = 4;

/**
 * Agents dispatched per replayed round: the tier 1 skills, once. Replay hands the audit
 * pass a single file (the diff), and `batchFiles` in `src/audit.ts` never splits one file,
 * so there is exactly one batch.
 */
export const TOOL_LOOP_AGENTS_PER_ROUND = TIER1_SKILLS.length;

let cachedVersion: string | undefined;
let cachedSkillChars: number | undefined;

function meanSkillChars(): number {
	cachedSkillChars ??=
		TIER1_SKILLS.reduce((sum, name) => sum + readSkillFile(name).length, 0) /
		TIER1_SKILLS.length;
	return cachedSkillChars;
}

/**
 * Strategy `a` with reviewer tools over a checkout of the PR head, with
 * `REVIEWER_TUNING.toolLoop` on for the duration of the run. Same agents, prompts and
 * model as `a`, so the paired comparison isolates the tools.
 */
export const strategyToolLoop: ReviewStrategy = {
	name: "tool-loop",
	get version() {
		cachedVersion ??= createHash("sha256")
			.update(JSON.stringify(["tool-loop", strategyA.version]))
			.digest("hex")
			.slice(0, 12);
		return cachedVersion;
	},
	needsCheckout: true,
	maxWallMs: AGENT_DEADLINE_MS + 60_000,
	notice:
		"replay uses lexical symbols only (no Serena), so a pass is not a result for the production tool set",
	estimateCost(input) {
		const promptChars = input.diff.length + meanSkillChars();
		return computeRepeatedCost(
			{
				promptTokens: (promptChars / CHARS_PER_TOKEN) * TOOL_LOOP_INPUT_FACTOR,
				completionTokens: EXPECTED_COMPLETION_TOKENS,
			},
			selectionFor(input).model,
			TIER1_SKILLS.length,
		);
	},
	/** Usage here is summed over every loop step of an agent, so no prompt-size tier is guessed: it is priced at the base rate. */
	actualCostUsd(input, usage) {
		const model = selectionFor(input).model;
		const entries = Object.values(usage);
		if (entries.length === 0) return undefined;
		let total = 0;
		for (const u of entries) {
			const cost = computeAggregateCost(u, model);
			if (cost === undefined) return undefined;
			total += cost;
		}
		return total;
	},
	async run(input: StrategyInput) {
		if (!input.checkout) throw new Error("tool-loop needs a checkout");
		const { env, dispose } = toolEnvForCheckout(
			input.checkout,
			input.files,
			input.signal,
		);
		const previous = REVIEWER_TUNING.toolLoop;
		REVIEWER_TUNING.toolLoop = true;
		try {
			const result = await runAuditStrategy(input, undefined, env);
			return { ...result, toolsAborted: input.signal.aborted };
		} finally {
			REVIEWER_TUNING.toolLoop = previous;
			await dispose();
		}
	},
};
