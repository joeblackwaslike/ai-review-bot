import { describe, expect, it } from "vitest";
import { globMatches } from "./glob-match.js";

describe("globMatches", () => {
	it.each([
		["src/a.ts", "*.ts", true],
		["a.ts", "*.ts", true],
		["src/a.py", "*.ts", false],
		["src/a.ts", "a.ts", true],
		["src/a.ts", "src/*.ts", true],
		["src/deep/a.ts", "src/*.ts", false],
		["lib/src/a.ts", "src/*.ts", false],
		["src/deep/a.ts", "src/**/*.ts", true],
		["src/a.ts", "src/**/*.ts", true],
		["src/a.ts", "/src/*.ts", true],
		["a/b/c.ts", "**/c.ts", true],
		["src/a.tsx", "*.{ts,tsx}", true],
		["src/a.js", "*.{ts,tsx}", false],
		["src/ab.ts", "a?.ts", true],
		["src/a.ts", "a?.ts", false],
		["src/a+b.ts", "a+b.ts", true],
	])("matches %s against %s as %s", (path, glob, expected) => {
		expect(globMatches(path, glob)).toBe(expected);
	});
});
