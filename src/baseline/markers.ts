export type ReviewMarkers = {
	cost?: number;
	agents?: number;
	tokens?: number;
};

const COST = /<!-- ai-review:cost=([0-9.]+) -->/g;
const AGENTS = /<!-- ai-review:agents=(\{.*?\}) -->/gs;

const lastCapture = (pattern: RegExp, body: string): string | undefined =>
	[...body.matchAll(pattern)].at(-1)?.[1];

const tokenCount = (agent: unknown): number => {
	if (typeof agent !== "object" || agent === null) return 0;
	const { inputTokens, outputTokens } = agent as Record<string, unknown>;
	return (
		(typeof inputTokens === "number" ? inputTokens : 0) +
		(typeof outputTokens === "number" ? outputTokens : 0)
	);
};

/**
 * Reads the cost and agents markers from a bot review body. A missing or
 * malformed marker leaves its fields undefined.
 */
export const parseReviewMarkers = (body: string): ReviewMarkers => {
	const markers: ReviewMarkers = {};
	const cost = Number(lastCapture(COST, body));
	if (Number.isFinite(cost)) markers.cost = cost;
	const raw = lastCapture(AGENTS, body);
	if (raw === undefined) return markers;
	try {
		const run = (JSON.parse(raw) as { r?: unknown }).r;
		if (Array.isArray(run)) {
			markers.agents = run.length;
			markers.tokens = run.reduce((sum, agent) => sum + tokenCount(agent), 0);
		}
	} catch {
		return markers;
	}
	return markers;
};
