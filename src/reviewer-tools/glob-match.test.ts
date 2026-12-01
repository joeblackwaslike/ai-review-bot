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

	it("does not backtrack on stacked double-star segments", () => {
		const start = performance.now();
		const hit = globMatches(`${"a/".repeat(30)}x`, `${"**/".repeat(10)}z`);
		expect(hit).toBe(false);
		expect(performance.now() - start).toBeLessThan(200);
	});

	it("does not backtrack on stacked single stars", () => {
		const start = performance.now();
		const hit = globMatches("a".repeat(5000), `${"*a".repeat(15)}b`);
		expect(hit).toBe(false);
		expect(performance.now() - start).toBeLessThan(200);
	});

	it("stays fast with many brace groups", () => {
		const start = performance.now();
		const glob = `${"{a,b}".repeat(40)}.ts`;
		expect(globMatches("a.ts", glob)).toBe(false);
		expect(performance.now() - start).toBeLessThan(200);
	});

	it.each([
		["src/a.ts", "src/**", true],
		["src/x/y/a.ts", "src/**", true],
		["src", "src/**", false],
		["x.ts", "**", true],
		["a/b/c.ts", "a/**/c.ts", true],
		["a/c.ts", "a/**/c.ts", true],
		["a/b/d.ts", "a/**/c.ts", false],
		["src/a[1].ts", "a[1].ts", true],
		["src/a1.ts", "a[1].ts", false],
		["a{b.ts", "a{b.ts", true],
		["a}b.ts", "a}b.ts", true],
		["x.a", "x.{a,{b,c}}", true],
		["x.c", "x.{a,{b,c}}", true],
		["x.d", "x.{a,{b,c}}", false],
		["x.ts", "x.{ts", false],
		["x.{ts", "x.{ts", true],
		["src/b/mod.ts", "src/{a,b}/mod.ts", true],
		["src/c/mod.ts", "src/{a,b}/mod.ts", false],
		["a.ts", "{a,b}.ts", true],
		["x/y/z.ts", "x/*/z.ts", true],
		["x/y/w/z.ts", "x/*/z.ts", false],
	])("matches %s against %s as %s (edge)", (path, glob, expected) => {
		expect(globMatches(path, glob)).toBe(expected);
	});
});
