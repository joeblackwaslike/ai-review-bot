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
					pull_requests: "read",
					metadata: "read",
				},
			},
		);
		expect(minted).toEqual({
			token: "ghs_x",
			expiresAtMs: Date.parse("2026-12-02T03:00:00Z"),
		});
	});
});
