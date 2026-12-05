import { describe, expect, it } from "vitest";
import { isTrustedForSandbox } from "./trust.js";

const trusted = {
	sender: { login: "joe", type: "User", permission: "write" as const },
	author: { login: "joe", type: "User" },
	headRepoFullName: "o/r",
	baseRepoFullName: "o/r",
};

describe("isTrustedForSandbox", () => {
	it("accepts a write-access human on a same-repository head", () => {
		expect(isTrustedForSandbox(trusted)).toBe(true);
		expect(
			isTrustedForSandbox({
				...trusted,
				sender: { ...trusted.sender, permission: "admin" },
			}),
		).toBe(true);
	});

	it("isTrustedForSandbox rejects bot sender, fork head, missing sender, sender without write", () => {
		expect(
			isTrustedForSandbox({
				...trusted,
				sender: { login: "dependabot[bot]", type: "Bot", permission: "write" },
			}),
		).toBe(false);
		expect(
			isTrustedForSandbox({ ...trusted, headRepoFullName: "fork/r" }),
		).toBe(false);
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

	it("rejects a bot author", () => {
		expect(
			isTrustedForSandbox({
				...trusted,
				author: { login: "renovate[bot]", type: "Bot" },
			}),
		).toBe(false);
	});
});
