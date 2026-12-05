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
		for (const permission of ["read", "none", undefined] as const) {
			expect(
				isTrustedForSandbox({
					...trusted,
					sender: { login: "joe", type: "User", permission },
				}),
			).toBe(false);
		}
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

	it("rejects a bot author, and a [bot] login whose type is not Bot", () => {
		expect(
			isTrustedForSandbox({
				...trusted,
				author: { login: "renovate[bot]", type: "Bot" },
			}),
		).toBe(false);
		expect(
			isTrustedForSandbox({
				...trusted,
				author: { login: "renovate[bot]", type: "User" },
			}),
		).toBe(false);
		expect(
			isTrustedForSandbox({
				...trusted,
				sender: { login: "x[bot]", type: "User", permission: "write" },
			}),
		).toBe(false);
	});
});
