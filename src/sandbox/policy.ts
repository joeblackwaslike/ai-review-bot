import {
	mintRepoToken,
	type TokenMinter,
} from "../materialize/watch-credentials.js";
import type { ProviderName } from "../providers/names.js";
import type {
	NetworkPolicy,
	NetworkPolicyRule,
	SandboxClient,
	SessionRef,
} from "./client.js";
import { SessionEndedError } from "./client.js";

/** An installation token is minted for an hour; past this age it is replaced. */
export const TOKEN_MAX_AGE_MS = 45 * 60_000;

const WRITE_METHODS = [
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
	"OPTIONS",
	"CONNECT",
	"TRACE",
];
const READ_ONLY: NetworkPolicyRule[] = [
	{ match: { method: WRITE_METHODS }, response: { statusCode: 403 } },
];
const PACKAGE_HOSTS = [
	"pypi.org",
	"files.pythonhosted.org",
	"registry.npmjs.org",
];

const PROVIDER_ACCESS: Record<
	ProviderName,
	{ host: string; headers(key: string): Record<string, string> }
> = {
	anthropic: {
		host: "api.anthropic.com",
		headers: (key) => ({ "x-api-key": key }),
	},
	openai: {
		host: "api.openai.com",
		headers: (key) => ({ authorization: `Bearer ${key}` }),
	},
	google: {
		host: "generativelanguage.googleapis.com",
		headers: (key) => ({ "x-goog-api-key": key }),
	},
};

/** What the backend knows about a live job that decides its network access. */
export interface ActiveJob {
	runId: string;
	repoName: string;
	providers: ProviderName[];
}

/** Credentials for the policy, read at orchestration time and never from the PR or the sandbox. */
export interface PolicyDeps {
	/** A token for reading `repoName`. It must never carry more than `contents: read` and `metadata: read`. */
	mintToken(repoName: string): Promise<string>;
	/** Provider API keys by provider name. */
	providerKeys(): Record<string, string>;
}

/** The GitHub token could not be minted. The cause is dropped because it can echo request headers. */
export class TokenMintError extends Error {
	constructor(readonly errorName: string) {
		super(`could not mint a GitHub installation token (${errorName})`);
		this.name = "TokenMintError";
	}
}

/** The sandbox rejected a policy update. The cause is dropped because it can echo the policy. */
export class PolicyUpdateError extends Error {
	constructor(
		readonly sandbox: string,
		readonly errorName: string,
	) {
		super(`could not update the network policy of ${sandbox} (${errorName})`);
		this.name = "PolicyUpdateError";
	}
}

const errorName = (error: unknown) =>
	error instanceof Error ? error.name : "Error";

/** Adapts the read-only `mintRepoToken` to `PolicyDeps.mintToken`. */
export const githubTokenMinter =
	(app: TokenMinter, installationId: number): PolicyDeps["mintToken"] =>
	async (repoName) =>
		(await mintRepoToken(app, installationId, repoName)).token;

/** The complete egress policy for the jobs live in one sandbox: allow-listed hosts only,
 * with credentials injected as request headers. Package registries answer writes with 403.
 * Throws when a needed provider has no key, so a policy is never built that quietly lacks one.
 * No live job means no access at all. */
export function buildPolicy(
	jobs: ActiveJob[],
	tokens: { github: string },
	keys: Record<string, string>,
): NetworkPolicy {
	if (jobs.length === 0) return "deny-all";
	const basic = Buffer.from(`x-access-token:${tokens.github}`).toString(
		"base64",
	);
	const allow: Record<string, NetworkPolicyRule[]> = {
		"github.com": [
			{ transform: [{ headers: { authorization: `Basic ${basic}` } }] },
		],
		"api.github.com": [
			{
				transform: [{ headers: { authorization: `Bearer ${tokens.github}` } }],
			},
		],
	};
	for (const host of PACKAGE_HOSTS) allow[host] = READ_ONLY;
	for (const provider of new Set(jobs.flatMap((job) => job.providers))) {
		const key = keys[provider];
		if (!key) throw new Error(`no API key is configured for ${provider}`);
		const access = PROVIDER_ACCESS[provider];
		allow[access.host] = [{ transform: [{ headers: access.headers(key) }] }];
	}
	return { allow };
}

/** Applies the network policy for a sandbox's live jobs and keeps the GitHub token in
 * process memory only, so no credential is ever written to Redis or logged. */
export class PolicyManager {
	private readonly tokens = new Map<
		string,
		{ value: string; mintedAt: number }
	>();

	constructor(
		private readonly deps: PolicyDeps,
		private readonly client: SandboxClient,
		private readonly clock: () => number,
	) {}

	/** Replaces the session's whole policy with the union over `jobs`. Returns when the
	 * token in use was minted, or undefined when no job is live. The caller holds the
	 * sandbox lock. Any failure leaves the previous policy in place and throws. */
	async apply(
		session: SessionRef,
		jobs: ActiveJob[],
	): Promise<number | undefined> {
		const first = jobs[0];
		if (!first) {
			this.tokens.delete(session.sandbox);
			await this.update(session, "deny-all");
			return undefined;
		}
		const token = await this.token(session.sandbox, first.repoName);
		await this.update(
			session,
			buildPolicy(jobs, { github: token.value }, this.deps.providerKeys()),
		);
		return token.mintedAt;
	}

	private async token(sandbox: string, repoName: string) {
		const cached = this.tokens.get(sandbox);
		if (cached && this.clock() - cached.mintedAt < TOKEN_MAX_AGE_MS)
			return cached;
		let value: string;
		try {
			value = await this.deps.mintToken(repoName);
		} catch (error) {
			throw new TokenMintError(errorName(error));
		}
		const minted = { value, mintedAt: this.clock() };
		this.tokens.set(sandbox, minted);
		return minted;
	}

	private async update(session: SessionRef, networkPolicy: NetworkPolicy) {
		try {
			await this.client.update(session, { networkPolicy });
		} catch (error) {
			if (error instanceof SessionEndedError) throw error;
			throw new PolicyUpdateError(session.sandbox, errorName(error));
		}
	}
}

/** The part of the backend `refreshPolicy` drives. */
export interface PolicyBackend {
	withSandboxLock<T>(
		sandbox: string,
		work: (token: string) => Promise<T | null>,
	): Promise<T>;
	syncPolicy(sandbox: string, token: string): Promise<void>;
}

/** Recomputes the sandbox's policy from its live jobs under the sandbox lock, re-minting
 * the GitHub token when it is older than 45 minutes. */
export async function refreshPolicy(
	backend: PolicyBackend,
	sandbox: string,
): Promise<void> {
	await backend.withSandboxLock(sandbox, async (token) => {
		await backend.syncPolicy(sandbox, token);
		return true;
	});
}
