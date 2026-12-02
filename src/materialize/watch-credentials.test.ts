import { describe, expect, it, vi } from "vitest";
import { mintRepoToken } from "./watch-credentials.js";

describe("mintRepoToken", () => {
	it("asks for a read-only token scoped to the one repository", async () => {
		const request = vi.fn(async () => ({
			data: { token: "ghs_x", expires_at: "2026-12-02T03:00:00Z" },
		}));

		const minted = await mintRepoToken({ octokit: { request } }, 42, "repo");

		expect(request).toHaveBeenCalledWith(
			"POST /app/installations/{installation_id}/access_tokens",
			{
				installation_id: 42,
				repositories: ["repo"],
				permissions: {
					contents: "read",
					metadata: "read",
				},
			},
		);
		expect(minted).toEqual({
			token: "ghs_x",
			expiresAtMs: Date.parse("2026-12-02T03:00:00Z"),
		});
	});

	it.each([
		["no token", { expires_at: "2026-12-02T03:00:00Z" }],
		["no expiry", { token: "ghs_x" }],
		["an unreadable expiry", { token: "ghs_x", expires_at: "soon" }],
	])("rejects a response with %s", async (_name, data) => {
		const request = vi.fn(async () => ({ data }));
		await expect(
			mintRepoToken({ octokit: { request } }, 42, "repo"),
		).rejects.toThrow("usable expiry");
	});

	it("passes a failed request up", async () => {
		const request = vi.fn(async () => {
			throw new Error("Unprocessable Entity");
		});
		await expect(
			mintRepoToken({ octokit: { request } }, 42, "repo"),
		).rejects.toThrow("Unprocessable Entity");
	});

	it("hands the abort signal to the request", async () => {
		const request = vi.fn(async () => ({
			data: { token: "ghs_x", expires_at: "2026-12-02T03:00:00Z" },
		}));
		const signal = new AbortController().signal;

		await mintRepoToken({ octokit: { request } }, 42, "repo", signal);

		expect(request).toHaveBeenCalledWith(
			expect.any(String),
			expect.objectContaining({ request: { signal } }),
		);
	});
});
