import { describe, expect, it } from "vitest";
import { escapeGlobPath, normalizeRepoPath, safeGlob } from "./paths.js";

describe("normalizeRepoPath", () => {
	it("drops a leading ./", () => {
		expect(normalizeRepoPath("./a.ts")).toEqual({ ok: true, path: "a.ts" });
	});

	it.each([
		"/etc/x",
		"a\\b",
		"a\0b",
		"../x",
		"a/../x",
		".GIT/config",
		"a/.git/x",
	])("rejects %j as bad_path", (p) => {
		expect(normalizeRepoPath(p)).toMatchObject({ error: "bad_path" });
	});

	it.each([
		"a\tb",
		"a\nb",
		"a\rb",
		"a\x01b",
		"a\x1fb",
		"a\x7fb",
	])("rejects control characters in %j", (p) => {
		expect(normalizeRepoPath(p)).toEqual({
			error: "bad_path",
			message: "control characters are not allowed",
		});
	});

	it("keeps the NUL message for NUL", () => {
		expect(normalizeRepoPath("a\0b")).toEqual({
			error: "bad_path",
			message: "NUL is not allowed",
		});
	});

	it.each([
		[".github/x", ".github/x"],
		[".gitignore", ".gitignore"],
		["a/.github/x.yml", "a/.github/x.yml"],
		["a/./b", "a/b"],
		["a//b", "a/b"],
		["a/b/", "a/b"],
		["./a/./b//c/", "a/b/c"],
	])("normalizes %j to %j", (input, expected) => {
		expect(normalizeRepoPath(input)).toEqual({ ok: true, path: expected });
	});

	it.each(["", ".", "./", "./."])("rejects %j as an empty path", (p) => {
		expect(normalizeRepoPath(p)).toEqual({
			error: "bad_path",
			message: "empty path",
		});
	});
});

describe("safeGlob", () => {
	it("rejects a negated glob as bad_args", () => {
		expect(safeGlob("!x")).toMatchObject({ error: "bad_args" });
	});

	it.each([
		"a\0b",
		"a\nb",
		"a\x7fb",
	])("rejects a glob with a control character %j", (glob) => {
		expect(safeGlob(glob)).toMatchObject({ error: "bad_args" });
	});

	it("rejects a glob longer than 256 characters", () => {
		expect(safeGlob("a".repeat(257))).toMatchObject({ error: "bad_args" });
		expect(safeGlob("a".repeat(256))).toEqual({
			ok: true,
			glob: "a".repeat(256),
		});
	});

	it("rejects a glob with more than 16 wildcards", () => {
		expect(safeGlob("*".repeat(17))).toMatchObject({ error: "bad_args" });
		expect(safeGlob("**/".repeat(10))).toMatchObject({ error: "bad_args" });
		expect(safeGlob("?*".repeat(8))).toEqual({
			ok: true,
			glob: "?*".repeat(8),
		});
	});

	it.each([
		["deep nesting", `${"{a,".repeat(5)}x${"}".repeat(5)}`],
		["too many groups", "{a,b}".repeat(9)],
		["hostile empty", `${"{,,".repeat(50)}x${"}".repeat(50)}`],
		["hostile repeated", `${"{a,a,".repeat(42)}x${"}".repeat(42)}`],
	])("rejects a glob with %s", (_label, glob) => {
		expect(safeGlob(glob)).toEqual({
			error: "bad_args",
			message: "glob has too many brace groups",
		});
	});

	it("accepts nesting depth 4 and 8 brace groups", () => {
		const nested = `${"{a,".repeat(4)}x${"}".repeat(4)}`;
		expect(safeGlob(nested)).toEqual({ ok: true, glob: nested });
		const flat = "{a,b}".repeat(8);
		expect(safeGlob(flat)).toEqual({ ok: true, glob: flat });
	});

	it("does not count escaped metacharacters toward the limits", () => {
		const path = `${"a*b?{c}".repeat(10)}.ts`;
		const glob = escapeGlobPath(path);
		expect(glob.length).toBeLessThanOrEqual(256);
		expect(safeGlob(glob)).toEqual({ ok: true, glob });
	});

	it("still counts an unescaped wildcard after an escaped backslash", () => {
		expect(safeGlob(`${"\\\\*".repeat(17)}`)).toMatchObject({
			error: "bad_args",
		});
	});

	it("passes through a normal glob and undefined", () => {
		expect(safeGlob("src/**/*.ts")).toEqual({ ok: true, glob: "src/**/*.ts" });
		expect(safeGlob(undefined)).toEqual({ ok: true });
	});
});

describe("escapeGlobPath", () => {
	it("escapes every glob metacharacter so the path matches only itself", () => {
		expect(escapeGlobPath("a*b?c[d]e{f}.ts")).toBe(
			"/a\\*b\\?c\\[d\\]e\\{f\\}.ts",
		);
	});

	it.each([
		["!neg.ts", "/\\!neg.ts"],
		["#comment.ts", "/\\#comment.ts"],
	])("escapes a leading %j", (input, expected) => {
		expect(escapeGlobPath(input)).toBe(expected);
	});

	it("leaves ! and # alone when they are not leading", () => {
		expect(escapeGlobPath("a!b#c.ts")).toBe("/a!b#c.ts");
	});

	it("escapes a backslash", () => {
		expect(escapeGlobPath("a\\b")).toBe("/a\\\\b");
	});

	it("leaves a nested ordinary path unchanged", () => {
		expect(escapeGlobPath("src/a-b_c.test.ts")).toBe("src/a-b_c.test.ts");
	});

	it("anchors a root-level path so it does not match at any depth", () => {
		expect(escapeGlobPath("README.md")).toBe("/README.md");
		expect(escapeGlobPath("x/!neg.ts")).toBe("x/!neg.ts");
	});
});
