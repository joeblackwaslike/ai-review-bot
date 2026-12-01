import { describe, expect, it } from "vitest";
import { compileGlob, globMatches } from "./glob-match.js";
import { escapeGlobPath } from "./paths.js";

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
		["src/a1.ts", "a[1].ts", true],
		["src/a[1].ts", "a[1].ts", false],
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

	it.each([
		["nested empty alternatives", `${"{,,".repeat(50)}x${"}".repeat(50)}`],
		["nested repeated alternatives", `${"{a,a,".repeat(42)}x${"}".repeat(42)}`],
	])("finishes fast on hostile brace nesting: %s", (_label, glob) => {
		const start = performance.now();
		globMatches("x", glob);
		compileGlob(glob);
		expect(performance.now() - start).toBeLessThan(200);
	});

	it("matches a glob with up to 512 brace combinations", () => {
		const glob =
			"{src,lib,app,test,docs,scripts}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,json,md,yml}";
		expect(globMatches("src/a/b.ts", glob)).toBe(true);
		expect(globMatches("scripts/x/y.yml", glob)).toBe(true);
		expect(globMatches("other/a/b.ts", glob)).toBe(false);
	});

	it("reports overflow for a glob that expands past 512 alternatives", () => {
		const glob = "{a,b,c,d,e,f,g,h}".repeat(4);
		expect(compileGlob(glob)).toEqual({ overflow: true });
	});

	it("compiles once and matches many paths", () => {
		const compiled = compileGlob("src/**/*.{ts,tsx}");
		if (!("matches" in compiled)) throw new Error("unexpected overflow");
		expect(compiled.matches("src/a/b.tsx")).toBe(true);
		expect(compiled.matches("src/a/b.py")).toBe(false);
	});

	it.each([
		["a1.ts", "a[12].ts", true],
		["a3.ts", "a[12].ts", false],
		["a2.ts", "a[1-3].ts", true],
		["a5.ts", "a[1-3].ts", false],
		["a2.ts", "a[!1].ts", true],
		["a1.ts", "a[!1].ts", false],
		["a1.ts", "a[^1].ts", false],
		["a].ts", "a[]x].ts", true],
		["a-.ts", "a[a\\-].ts", true],
		["a[.ts", "a[.ts", true],
		["app/[id]/x.ts", "app/\\[id\\]/*.ts", true],
		["app/i/x.ts", "app/\\[id\\]/*.ts", false],
		["a*b.ts", "a\\*b.ts", true],
		["axb.ts", "a\\*b.ts", false],
		["a/b.ts", "a[/]b.ts", false],
	])("matches %s against %s as %s (classes and escapes)", (path, glob, expected) => {
		expect(globMatches(path, glob)).toBe(expected);
	});

	it.each([
		"src/a*b.ts",
		"app/[id]/page.ts",
		"x/a?b{c,d}.ts",
		"x/{a}/[b].ts",
		"/x/#hash.ts",
		"x/!neg.ts",
		"README[1].md",
		"a*.ts",
		"a{b}.ts",
	])("round-trips %s through escapeGlobPath", (path) => {
		const plain = path.replace(/^\//, "");
		expect(globMatches(plain, escapeGlobPath(plain))).toBe(true);
		expect(globMatches(`${plain}x`, escapeGlobPath(plain))).toBe(false);
	});

	it("stays fast on hostile character classes", () => {
		const start = performance.now();
		const glob = `${"*[ab]".repeat(15)}c`;
		expect(globMatches("ab".repeat(2500), glob)).toBe(false);
		expect(globMatches("a".repeat(5000), `${"[a-z]*".repeat(15)}[!a]`)).toBe(
			false,
		);
		expect(performance.now() - start).toBeLessThan(200);
	});
});
