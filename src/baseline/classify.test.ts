import { describe, expect, it } from "vitest";
import { type BaselineComment, classifyRepeats } from "./classify.js";

const comment = (
	bot: string,
	round: number,
	title: string,
	body: string,
): BaselineComment => ({ bot, severity: "P2", round, title, body });

describe("classifyRepeats", () => {
	it("counts a later-round near-duplicate from the same bot as a repeat", () => {
		const comments = [
			comment(
				"anthropicreviewbot[bot]",
				1,
				"Quadratic regex scan",
				"trailing backslash regex has no start anchor and stalls on long runs",
			),
			comment(
				"anthropicreviewbot[bot]",
				2,
				"Quadratic regex scan again",
				"trailing backslash regex has no start anchor and stalls on long runs",
			),
			comment(
				"anthropicreviewbot[bot]",
				3,
				"Missing null check",
				"config loader dereferences an undefined environment value",
			),
		];
		expect(classifyRepeats(comments).repeatShare).toBeCloseTo(1 / 3);
	});

	it("does not count a lookalike from a different bot", () => {
		const comments = [
			comment(
				"anthropicreviewbot[bot]",
				1,
				"Quadratic regex scan",
				"trailing backslash regex has no start anchor",
			),
			comment(
				"codexreviewbot[bot]",
				2,
				"Quadratic regex scan",
				"trailing backslash regex has no start anchor",
			),
		];
		expect(classifyRepeats(comments).repeatShare).toBe(0);
	});

	it("does not count the same round as a repeat and returns 0 when empty", () => {
		const same = [
			comment("anthropicreviewbot[bot]", 1, "Same title", "same body text"),
			comment("anthropicreviewbot[bot]", 1, "Same title", "same body text"),
		];
		expect(classifyRepeats(same).repeatShare).toBe(0);
		expect(classifyRepeats([]).repeatShare).toBe(0);
	});

	it("counts a Jaccard of exactly 0.3 as a repeat and just below as not", () => {
		const bot = "anthropicreviewbot[bot]";
		const first = comment(bot, 1, "", "a b c d e f g");
		const atBoundary = comment(bot, 2, "", "a b c h i j");
		const justBelow = comment(bot, 2, "", "a b c h i j k");
		expect(classifyRepeats([first, atBoundary]).repeatShare).toBeCloseTo(1 / 2);
		expect(classifyRepeats([first, justBelow]).repeatShare).toBe(0);
	});
});
