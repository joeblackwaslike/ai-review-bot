import type { Ledger } from "../ledger/types.js";
import type { ModelReview, PullFile } from "../review.js";
import type { ReviewerId } from "../reviewer-id.js";
import type { AgentRunEvent } from "../reviewer-tools/loop.js";
import type { FrozenFixture } from "./frozen.js";
import type { LiveFinding } from "./live.js";
import type { CandidateRecord, Provider, Round, RoundUsage } from "./types.js";

export interface CheckoutHandle {
	path: string;
	baseSha: string;
	headSha: string;
}

export interface FrozenHistory {
	ledger: Ledger;
}

export interface ToolCallRecord {
	name: string;
	/** Provider billed for this call when it differs from the cell's provider. */
	provider?: Provider | undefined;
	wallMs: number;
	costUsd: number;
}

export interface StrategyInput {
	fixture: FrozenFixture;
	/** Route and price with this reviewer instead of the fixture's own (`replay --live --as`). */
	asReviewer?: ReviewerId | undefined;
	round: Round;
	diff: string;
	files: PullFile[];
	/** The PR title and description, when the input has them (seeds do). */
	title?: string | undefined;
	body?: string | null | undefined;
	approximateDiff: boolean;
	checkout: CheckoutHandle | null;
	history: FrozenHistory;
	/** A cap, never a target. A strategy's first call is always allowed; callers gate it with `estimateCost` before running. */
	budget: { maxUsd: number; maxWallMs: number };
	/** What spend-matched strategies aim for: A's cost for this round, set by the grid runner. */
	spendTargetUsd?: number | undefined;
	/** Relative spend-match tolerance for a0; defaults to 0.10. */
	tolerance?: number | undefined;
	signal: AbortSignal;
}

export interface StrategyResult {
	findings: LiveFinding[];
	candidates: CandidateRecord[];
	/** Overwritten by `runStrategy`; strategies may leave it empty. */
	posted: CandidateRecord[];
	/** Candidates grouped by producing agent; the harness filters these into `posted`. */
	agentReviews: { skill: string; review: ModelReview }[];
	usage: RoundUsage;
	toolCalls: ToolCallRecord[];
	/** One event per agent that ran the tool loop; empty or absent for diff-only strategies. */
	agentRuns?: AgentRunEvent[] | undefined;
	/** True when the round's abort signal had fired by the end of the run, so tool calls may have been cut off. */
	toolsAborted?: boolean | undefined;
	/** The model the round was routed to, so saved runs can be checked for a model mismatch between arms. */
	model?: string | undefined;
	/** Set by spend-matched strategies (a0): what they aimed for and hit. */
	spend?:
		| {
				targetUsd: number | null;
				achievedUsd: number;
				withinTolerance: boolean;
				failedAttempts: number;
		  }
		| undefined;
	wallMs: number;
}

export interface ReviewStrategy {
	name: string;
	version: string;
	needsCheckout: boolean;
	/** Wall limit for one round; the live tier's default applies when absent. */
	maxWallMs?: number | undefined;
	/** Printed once at the start of a live run. */
	notice?: string | undefined;
	/** Actual cost of a finished round from its usage; when present the live tier accumulates it instead of the estimate and stops once the cap is reached. */
	actualCostUsd?(input: StrategyInput, usage: RoundUsage): number | undefined;
	/** Undefined when the selected model has no known price. */
	estimateCost(input: StrategyInput): number | undefined;
	run(input: StrategyInput): Promise<StrategyResult>;
}

export class UnknownStrategyError extends Error {}

const registry = new Map<string, ReviewStrategy>();

export function registerStrategy(s: ReviewStrategy): void {
	if (registry.has(s.name)) {
		throw new Error(`strategy already registered: ${s.name}`);
	}
	registry.set(s.name, s);
}

export function strategyNames(): string[] {
	return [...registry.keys()].sort();
}

export function getStrategy(name: string): ReviewStrategy {
	const s = registry.get(name);
	if (!s) {
		throw new UnknownStrategyError(
			`unknown strategy "${name}"; registered: ${strategyNames().join(", ")}`,
		);
	}
	return s;
}

export function resetStrategiesForTest(): void {
	registry.clear();
}
