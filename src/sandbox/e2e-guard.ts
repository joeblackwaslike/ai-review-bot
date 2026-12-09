import { providerKeySpec } from "../config/env.js";
import { PROVIDER_NAMES, type ProviderName } from "../providers/names.js";

type Env = Record<string, string | undefined>;

export type E2eCheck = { ok: true } | { ok: false; problems: string[] };

const TARGET = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#([1-9][0-9]*)$/;

/** `owner/repo#number`, or null. */
export function parseTarget(
	value: string,
): { owner: string; repo: string; pullNumber: number } | null {
	const match = TARGET.exec(value);
	if (
		!match ||
		[match[1], match[2]].some((part) => part === "." || part === "..")
	)
		return null;
	return {
		owner: match[1] as string,
		repo: match[2] as string,
		pullNumber: Number(match[3]),
	};
}

const has = (env: Env, name: string) => Boolean(env[name]?.trim());
const REVIEWER_PROVIDER: Record<string, ProviderName> = {
	claude: "anthropic",
	openai: "openai",
	codex: "openai",
};

/** The environment names that can hold the selected reviewer's provider key. */
function providerKeyNames(reviewer: string): string[] {
	const provider = REVIEWER_PROVIDER[reviewer];
	const providers = provider ? [provider] : PROVIDER_NAMES;
	return providers.flatMap((name) => {
		const spec = providerKeySpec(name);
		return [spec.envName, ...spec.aliases.map((alias) => alias.name)];
	});
}

/**
 * Decides whether the end-to-end script may touch Vercel. It needs the explicit
 * opt-in `SANDBOX_E2E=1`, Vercel auth (an OIDC token, or an access token with
 * team and project), and every input a real review needs. The result lists each
 * problem so the script can print them all at once.
 */
export function checkE2eEnv(env: Env): E2eCheck {
	const problems: string[] = [];
	if (env.SANDBOX_E2E !== "1")
		problems.push("set SANDBOX_E2E=1 to run against real Vercel (costs money)");
	const oidc = has(env, "VERCEL_OIDC_TOKEN");
	const token =
		has(env, "VERCEL_TOKEN") &&
		has(env, "VERCEL_TEAM_ID") &&
		has(env, "VERCEL_PROJECT_ID");
	if (!oidc && !token)
		problems.push(
			"Vercel auth is missing: set VERCEL_OIDC_TOKEN, or VERCEL_TOKEN with VERCEL_TEAM_ID and VERCEL_PROJECT_ID",
		);
	if (env.CI && env.SANDBOX_E2E_ALLOW_CI !== "1")
		problems.push(
			"CI is set: refusing to spend money from CI; set SANDBOX_E2E_ALLOW_CI=1 to override",
		);
	const keyNames = providerKeyNames(
		env.SANDBOX_E2E_REVIEWER?.trim() || "claude",
	);
	if (!keyNames.some((name) => has(env, name)))
		problems.push(`set the model provider key: ${keyNames.join(" or ")}`);
	if (!parseTarget(env.SANDBOX_E2E_PR ?? ""))
		problems.push(
			"set SANDBOX_E2E_PR=owner/repo#number to a PR on a small repo",
		);
	for (const name of [
		"SANDBOX_E2E_SENDER",
		"RUNNER_IMAGE",
		"JOB_BUNDLE_PATH",
		"KV_REST_API_URL",
		"KV_REST_API_TOKEN",
	])
		if (!has(env, name)) problems.push(`set ${name}`);
	return problems.length === 0 ? { ok: true } : { ok: false, problems };
}
