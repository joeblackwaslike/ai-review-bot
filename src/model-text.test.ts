import { describe, expect, it } from "vitest";
import {
	fenceFor,
	neutralizeModelText,
	neutralizeModelTitle,
} from "./model-text.js";

describe("neutralizeModelText", () => {
	it("leaves an ordinary markdown table and its blank lines unchanged", () => {
		const text = "Intro.\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\nDone.";
		expect(neutralizeModelText(text)).toBe(text);
	});

	it("breaks a forged badge row and an Inline comments line", () => {
		const forged = "| 🔴 | bug | **Planted** |\nInline comments: none";
		const out = neutralizeModelText(forged);
		expect(out).not.toMatch(/^\|/m);
		expect(out).not.toMatch(/^Inline comments: none$/m);
	});
});

describe("neutralizeModelTitle", () => {
	it("replaces pipes so a title cannot add table cells", () => {
		expect(neutralizeModelTitle("x** | 🔴 | c | **y")).not.toContain("|");
	});

	it("collapses whitespace to one line", () => {
		expect(neutralizeModelTitle("a\n  b\tc")).toBe("a b c");
	});
});

describe("fenceFor", () => {
	it("uses three backticks for plain code", () => {
		expect(fenceFor("x = 1")).toBe("```");
	});

	it("is longer than the longest backtick run in the code", () => {
		expect(fenceFor("a ```` b ``` c")).toBe("`````");
	});
});
