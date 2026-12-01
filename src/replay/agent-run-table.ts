import type { AgentRunEvent } from "../reviewer-tools/loop.js";

const HEADER = [
	"strategy",
	"runs",
	"steps",
	"model time",
	"tool time",
	"findings",
	"cited",
	"unverified",
	"retries",
	"retries",
	"calls by name",
	"exhausted",
];

const sum = (values: number[]): number => values.reduce((a, b) => a + b, 0);

function tally(entries: Iterable<[string, number]>): string {
	const totals = new Map<string, number>();
	for (const [key, n] of entries) totals.set(key, (totals.get(key) ?? 0) + n);
	return totals.size === 0
		? "-"
		: [...totals].map(([key, n]) => `${key} ${n}`).join(", ");
}

function tallyCalls(runs: AgentRunEvent[]): string {
	const totals = new Map<string, { n: number; errors: number }>();
	for (const r of runs) {
		for (const [name, c] of Object.entries(r.calls)) {
			const t = totals.get(name) ?? { n: 0, errors: 0 };
			t.n += c.n;
			t.errors += c.errors;
			totals.set(name, t);
		}
	}
	return totals.size === 0
		? "-"
		: [...totals]
				.map(
					([name, t]) =>
						`${name} ${t.n}${t.errors ? ` (${t.errors} err)` : ""}`,
				)
				.join(", ");
}

function row(strategy: string, runs: AgentRunEvent[]): string[] {
	return [
		strategy,
		String(runs.length),
		String(sum(runs.map((r) => r.steps))),
		`${sum(runs.flatMap((r) => r.modelMs))}ms`,
		`${sum(runs.flatMap((r) => r.toolMs))}ms`,
		String(sum(runs.map((r) => r.findings))),
		String(sum(runs.map((r) => r.cited))),
		String(sum(runs.map((r) => r.unverified))),
		String(sum(runs.map((r) => r.retries))),
		tallyCalls(runs),
		tally(
			runs.flatMap((r): [string, number][] =>
				r.exhausted ? [[r.exhausted, 1]] : [],
			),
		),
	];
}

/**
 * The `agent_run` table for `replay --live`: one row per strategy that ran the tool
 * loop, summing steps, model and tool time, findings, cited, unverified, retries, the calls
 * by tool name with their error counts and the exhausted reasons across that strategy's agent runs.
 */
export function formatAgentRunTable(
	runsByStrategy: Record<string, AgentRunEvent[]>,
): string {
	const rows = Object.entries(runsByStrategy)
		.filter(([, runs]) => runs.length > 0)
		.map(([strategy, runs]) => row(strategy, runs));
	if (rows.length === 0) return "agent_run: no agent_run events recorded";
	return ["agent_run", HEADER, ...rows]
		.map((line) => (typeof line === "string" ? line : line.join("  ")))
		.join("\n");
}
