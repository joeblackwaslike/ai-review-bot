import { describe, expect, it } from "vitest";
import { isTrustedForSandbox } from "./trust.js";

const trusted = {
	sender: { login: "joe", type: "User", permission: "write" as const },
	author: { login: "joe", type: "User" },
	authorAssociation: "MEMBER",
	headRepoId: 42 as number | null,
	baseRepoId: 42,
};

describe("isTrustedForSandbox", () => {
	it("accepts a write-access human with a trusted association on a same-repository head", () => {
		expect(isTrustedForSandbox(trusted)).toBe(true);
		expect(
			isTrustedForSandbox({
				...trusted,
				sender: { ...trusted.sender, permission: "admin" },
			}),
		).toBe(true);
		for (const authorAssociation of ["OWNER", "MEMBER", "COLLABORATOR"]) {
			expect(isTrustedForSandbox({ ...trusted, authorAssociation })).toBe(true);
		}
	});

	it("isTrustedForSandbox rejects bot sender, fork head, missing sender, sender without write", () => {
		expect(
			isTrustedForSandbox({
				...trusted,
				sender: { login: "dependabot[bot]", type: "Bot", permission: "write" },
			}),
		).toBe(false);
		expect(isTrustedForSandbox({ ...trusted, headRepoId: 7 })).toBe(false);
		expect(isTrustedForSandbox({ ...trusted, sender: undefined })).toBe(false);
		for (const permission of ["read", "none"] as const) {
			expect(
				isTrustedForSandbox({
					...trusted,
					sender: { login: "joe", type: "User", permission },
				}),
			).toBe(false);
		}
		expect(
			isTrustedForSandbox({
				...trusted,
				sender: { login: "joe", type: "User" },
			}),
		).toBe(false);
	});

	it("rejects a deleted fork (null head repo id)", () => {
		expect(isTrustedForSandbox({ ...trusted, headRepoId: null })).toBe(false);
	});

	it("rejects an untrusted or missing author association", () => {
		for (const authorAssociation of [
			"CONTRIBUTOR",
			"FIRST_TIME_CONTRIBUTOR",
			"NONE",
			undefined,
		]) {
			expect(isTrustedForSandbox({ ...trusted, authorAssociation })).toBe(
				false,
			);
		}
	});

	it.each([
		[
			"sender typed Bot without a [bot] suffix",
			{ sender: { login: "robot", type: "Bot", permission: "write" as const } },
		],
		[
			"author typed Bot without a [bot] suffix",
			{ author: { login: "robot", type: "Bot" } },
		],
		[
			"author login with a [bot] suffix and type User",
			{ author: { login: "renovate[bot]", type: "User" } },
		],
		[
			"author login with an upper-case [BOT] suffix",
			{ author: { login: "renovate[BOT]", type: "User" } },
		],
		[
			"sender login with a [bot] suffix and type User",
			{
				sender: {
					login: "x[bot]",
					type: "User",
					permission: "write" as const,
				},
			},
		],
	])("rejects a %s", (_name, override) => {
		expect(isTrustedForSandbox({ ...trusted, ...override })).toBe(false);
	});

	it.each([
		["both undefined", undefined, undefined],
		["head undefined", undefined, 42],
		["base undefined", 42, undefined],
		["string ids", "42", "42"],
		["NaN ids", Number.NaN, Number.NaN],
		["zero ids", 0, 0],
		["negative ids", -5, -5],
		["fractional ids", 1.5, 1.5],
		["unsafe ids", 2 ** 53, 2 ** 53],
		["infinite ids", Number.POSITIVE_INFINITY, Number.POSITIVE_INFINITY],
	])("rejects non-numeric repo ids (%s)", (_name, headRepoId, baseRepoId) => {
		const input = {
			...trusted,
			headRepoId,
			baseRepoId,
		} as unknown as Parameters<typeof isTrustedForSandbox>[0];
		expect(isTrustedForSandbox(input)).toBe(false);
	});

	it("rejects a lower-case association", () => {
		expect(
			isTrustedForSandbox({ ...trusted, authorAssociation: "member" }),
		).toBe(false);
	});

	it.each([
		[
			"sender login",
			{ sender: { login: 5, type: "User", permission: "write" } },
		],
		[
			"sender type",
			{ sender: { login: "joe", type: null, permission: "write" } },
		],
		["author login", { author: { login: undefined, type: "User" } }],
		["author type", { author: { login: "joe", type: 7 } }],
		["author (null)", { author: null }],
		["author (undefined)", { author: undefined }],
		["author (a string)", { author: "joe" }],
		["sender (a string)", { sender: "joe" }],
	])("returns false instead of throwing on a malformed %s", (_name, override) => {
		const input = { ...trusted, ...override } as unknown as Parameters<
			typeof isTrustedForSandbox
		>[0];
		expect(isTrustedForSandbox(input)).toBe(false);
	});
});
