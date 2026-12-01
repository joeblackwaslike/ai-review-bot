import { describe, expect, it } from "vitest";
import type { AgentRunEvent } from "../reviewer-tools/loop.js";
import { formatAgentRunTable } from "./agent-run-table.js";

const run = (over: Partial<AgentRunEvent> = {}): AgentRunEvent => ({
	skillPath: "skills/code-reviewer.md",
	steps: 3,
	modelMs: [1000, 2000, 500],
	toolMs: [100, 50],
	calls: { read_file: { n: 2, ms: 120, bytes: 900, errors: 0 } },
	retries: 0,
	findings: 4,
	cited: 3,
	unverified: 1,
	...over,
});

describe("formatAgentRunTable", () => {
	it("says no agent runs were recorded when no strategy used the tool loop", () => {
		expect(formatAgentRunTable({ a: [] })).toContain("no agent_run events");
	});

	it("sums steps, model time, tool time, findings, cited and unverified per strategy", () => {
		const table = formatAgentRunTable({
			"tool-loop": [run(), run({ steps: 5, modelMs: [10], toolMs: [5] })],
		});
		const row = table.split("\n").find((l) => l.startsWith("tool-loop"));
		expect(row).toBeDefined();
		const cells = (row as string).split(/\s{2,}/);
		expect(cells.slice(0, 8)).toEqual([
			"tool-loop",
			"2",
			"8",
			"3510ms",
			"155ms",
			"8",
			"6",
			"2",
		]);
	});

	it("lists calls by tool name and counts exhausted reasons", () => {
		const table = formatAgentRunTable({
			"tool-loop": [
				run({
					calls: {
						read_file: { n: 2, ms: 1, bytes: 1, errors: 0 },
						search: { n: 1, ms: 1, bytes: 1, errors: 0 },
					},
					exhausted: "steps",
				}),
				run({
					calls: { read_file: { n: 3, ms: 1, bytes: 1, errors: 0 } },
					exhausted: "steps",
				}),
				run({ exhausted: "deadline" }),
			],
		});
		expect(table).toContain("read_file 7, search 1");
		expect(table).toContain("steps 2, deadline 1");
	});

	it("prints one row per strategy and none for a strategy without runs", () => {
		const table = formatAgentRunTable({ a: [], "tool-loop": [run()] });
		expect(table.split("\n").filter((l) => /^(a|tool-loop)\s/.test(l))).toEqual(
			[expect.stringMatching(/^tool-loop\s/)],
		);
	});

	it("sums retries per strategy", () => {
		const table = formatAgentRunTable({
			"tool-loop": [run({ retries: 1 }), run(), run({ retries: 1 })],
		});
		const row = table.split("\n").find((l) => l.startsWith("tool-loop"));
		expect((row as string).split(/\s{2,}/)[8]).toBe("2");
	});

	it("shows tool errors next to the call count only when there are some", () => {
		const table = formatAgentRunTable({
			"tool-loop": [
				run({
					calls: {
						read_file: { n: 2, ms: 1, bytes: 1, errors: 2 },
						search: { n: 1, ms: 1, bytes: 1, errors: 0 },
					},
				}),
				run({ calls: { read_file: { n: 3, ms: 1, bytes: 1, errors: 1 } } }),
			],
		});
		expect(table).toContain("read_file 5 (3 err), search 1");
	});

	it("has as many header cells as every row has cells", () => {
		const table = formatAgentRunTable({
			"tool-loop": [run({ exhausted: "steps" })],
			other: [run()],
		});
		const [, header, ...rows] = table.split("\n");
		const headerCells = (header as string).split(/\s{2,}/);
		expect(rows).toHaveLength(2);
		for (const r of rows)
			expect(r.split(/\s{2,}/)).toHaveLength(headerCells.length);
		expect(new Set(headerCells).size).toBe(headerCells.length);
	});

	it("puts calls by name and exhausted in the same columns as their headers", () => {
		const table = formatAgentRunTable({
			"tool-loop": [run({ exhausted: "steps" })],
		});
		const [, header, row] = table.split("\n");
		const headerCells = (header as string).split(/\s{2,}/);
		const cells = (row as string).split(/\s{2,}/);
		expect(cells[headerCells.indexOf("calls by name")]).toBe("read_file 2");
		expect(cells[headerCells.indexOf("exhausted")]).toBe("steps 1");
	});
});
