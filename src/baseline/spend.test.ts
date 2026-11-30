import { describe, expect, it } from "vitest";
import { formatSpend } from "./spend.js";

describe("formatSpend", () => {
	it("prints exact totals when every review has markers", () => {
		expect(
			formatSpend([
				{ cost: 0.5, agents: 2, tokens: 100 },
				{ cost: 0.25, agents: 3, tokens: 50 },
			]),
		).toBe("cost=$0.75 agents=5 tokens=150");
	});

	it("marks a lower bound when some reviews lack markers", () => {
		expect(formatSpend([{ cost: 0.5, agents: 2, tokens: 100 }, {}])).toBe(
			"cost=$0.50+ (1 unknown) agents=2+ (1 unknown) tokens=100+ (1 unknown)",
		);
	});

	it("prints n/a when no review has markers", () => {
		expect(formatSpend([{}, {}])).toBe("cost=n/a agents=n/a tokens=n/a");
	});

	it("treats each field independently", () => {
		expect(formatSpend([{ cost: 1 }, { agents: 4, tokens: 9 }])).toBe(
			"cost=$1.00+ (1 unknown) agents=4+ (1 unknown) tokens=9+ (1 unknown)",
		);
	});
});
