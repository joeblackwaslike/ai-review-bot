import type { MintedToken } from "./credential-server.js";

/** The slice of the GitHub App client needed to mint an installation token. */
export interface TokenMinter {
	octokit: {
		request: (
			route: string,
			params: Record<string, unknown>,
		) => Promise<{ data: { token: string; expires_at: string } }>;
	};
}

/**
 * Mints a read-only installation token scoped to one repository. The permissions are the
 * minimum a clone, a PR fetch and an on-demand blob fetch need.
 */
export async function mintRepoToken(
	app: TokenMinter,
	installationId: number,
	repo: string,
): Promise<MintedToken> {
	const { data } = await app.octokit.request(
		"POST /app/installations/{installation_id}/access_tokens",
		{
			installation_id: installationId,
			repositories: [repo],
			permissions: {
				contents: "read",
				pull_requests: "read",
				metadata: "read",
			},
		},
	);
	return { token: data.token, expiresAtMs: Date.parse(data.expires_at) };
}
