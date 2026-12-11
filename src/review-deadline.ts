export const VERCEL_FUNCTION_LIMIT_MS = 800_000;
export const FINISH_RESERVE_MS = 60_000;

export function agentDeadline(input: {
	agentStartMs: number;
	agentBudgetMs: number;
	requestStartedAtMs?: number | undefined;
}): number {
	const budgeted = input.agentStartMs + input.agentBudgetMs;
	if (input.requestStartedAtMs === undefined) return budgeted;
	return Math.min(
		budgeted,
		input.requestStartedAtMs + VERCEL_FUNCTION_LIMIT_MS - FINISH_RESERVE_MS,
	);
}

/** Thrown when every review agent was skipped because the time budget had already run out. */
export class ReviewTimeBudgetError extends Error {
	constructor() {
		super("All review agents were skipped: the review time budget ran out");
		this.name = "ReviewTimeBudgetError";
	}
}
