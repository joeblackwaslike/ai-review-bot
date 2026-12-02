import type { MintedToken } from "./credential-server.js";

/** The slice of the GitHub App client needed to mint an installation token. */
export interface TokenMinter {
	octokit: {
		request: (
			route: string,
			params: Record<string, unknown>,
		) => Promise<{ data: { token?: string; expires_at?: string } }>;
	};
}

/**
 * Mints a read-only installation token scoped to one repository. `contents: read` covers a
 * clone, a `refs/pull/N/head` fetch and on-demand blob fetches; `metadata: read` is
 * mandatory for any installation token.
 */
export async function mintRepoToken(
	app: TokenMinter,
	installationId: number,
	repo: string,
	signal?: AbortSignal,
): Promise<MintedToken> {
	const { data } = await app.octokit.request(
		"POST /app/installations/{installation_id}/access_tokens",
		{
			installation_id: installationId,
			repositories: [repo],
			permissions: { contents: "read", metadata: "read" },
			...(signal ? { request: { signal } } : {}),
		},
	);
	const expiresAtMs = Date.parse(data.expires_at ?? "");
	if (!data.token || !Number.isFinite(expiresAtMs)) {
		throw new Error(
			"GitHub returned an installation token without a usable expiry",
		);
	}
	return { token: data.token, expiresAtMs };
}
