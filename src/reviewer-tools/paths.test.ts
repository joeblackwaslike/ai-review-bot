import { describe, expect, it } from "vitest";
import { normalizeRepoPath, safeGlob } from "./paths.js";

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

	it("passes through a normal glob and undefined", () => {
		expect(safeGlob("src/**/*.ts")).toEqual({ ok: true, glob: "src/**/*.ts" });
		expect(safeGlob(undefined)).toEqual({ ok: true });
	});
});
