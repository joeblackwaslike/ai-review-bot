import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runAuditPass } from "../../audit.js";
import { computeRepeatedCost } from "../../models.js";
import { TIER1_SKILLS } from "../../review.js";
import type { ToolEnv } from "../../reviewer-tools/tool-set.js";
import { legacyTierMap, routeReviewerModel } from "../../router.js";
import {
	resolveSelectionAuth,
	routerContext,
	toLiveReviewOutput,
} from "../live-wiring.js";
import type {
	ReviewStrategy,
	StrategyInput,
	StrategyResult,
} from "../strategy.js";
import { fixtureReviewer } from "../types.js";

const AGENTS_PER_REVIEW = 5;
export const CHARS_PER_TOKEN = 4;
export const EXPECTED_COMPLETION_TOKENS = 2000;

const skillsDir = fileURLToPath(new URL("../../../skills", import.meta.url));

export const readSkillFile = (name: string): string =>
	readFileSync(`${skillsDir}/${name}`, "utf8");

export function strategyVersion(readSkill: (name: string) => string): string {
	const names = [...TIER1_SKILLS].sort();
	return createHash("sha256")
		.update(
			JSON.stringify([
				names.map((n) => [n, readSkill(n)]),
				legacyTierMap("claude"),
				legacyTierMap("codex"),
			]),
		)
		.digest("hex")
		.slice(0, 12);
}

let cachedVersion: string | undefined;

export const selectionFor = (input: StrategyInput) =>
	routeReviewerModel(
		routerContext(input.files),
		input.asReviewer ?? fixtureReviewer(input.fixture),
	).selection;

export async function runAuditStrategy(
	input: StrategyInput,
	diffModelSection?: string,
	tools?: ToolEnv,
): Promise<StrategyResult> {
	const started = Date.now();
	const { fixture } = input;
	const selection = selectionFor(input);
	const auth = await resolveSelectionAuth(selection.provider);
	const result = await runAuditPass({
		files: [{ path: "replay.diff", content: input.diff }],
		selection,
		extraInstructions: "",
		meta: { owner: fixture.owner, repo: fixture.repo, ref: "replay" },
		auth,
		...(diffModelSection ? { diffModelSection } : {}),
		...(tools ? { tools } : {}),
	});
	if (result.agentsAttempted > 0 && result.agentsSucceeded === 0)
		throw new Error(`all ${result.agentsAttempted} review agents failed`);
	return {
		...toLiveReviewOutput(result),
		posted: [],
		agentReviews: result.agentReviews,
		toolCalls: [],
		agentRuns: result.agentRuns,
		model: selection.model,
		wallMs: Date.now() - started,
	};
}

export const strategyA: ReviewStrategy = {
	name: "a",
	get version() {
		cachedVersion ??= strategyVersion(readSkillFile);
		return cachedVersion;
	},
	needsCheckout: false,
	estimateCost(input) {
		return computeRepeatedCost(
			{
				promptTokens: input.diff.length / CHARS_PER_TOKEN,
				completionTokens: EXPECTED_COMPLETION_TOKENS,
			},
			selectionFor(input).model,
			AGENTS_PER_REVIEW,
		);
	},
	run: (input) => runAuditStrategy(input),
};
