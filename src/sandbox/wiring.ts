import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";
import { getConfigTree } from "../config/load.js";
import type { AppConfig } from "../config.js";
import type { KvClient } from "../feedback/kv.js";
import { resolveProviderCredentials } from "../providers/credentials.js";
import { PROVIDER_NAMES } from "../providers/names.js";
import type { RepoOverrides } from "../repo-config/merge.js";
import {
	acquireReviewClaim,
	releaseReviewClaim,
	renewReviewClaim,
	reviewClaimKey,
} from "../review-claim.js";
import { legacyProviderOf } from "../reviewer-id.js";
import { REVIEWER_TUNING } from "../reviewer-tuning.js";
import type { ReviewRunMessage } from "../scheduler.js";
import { createPrepare } from "./admission.js";
import {
	type BackendDeps,
	SandboxBackend,
	type SandboxEvent,
} from "./backend.js";
import { createVercelSandboxClient, type SandboxClient } from "./client.js";
import { githubTokenMinter, refreshPolicy } from "./policy.js";
import { createPostDeps, type ReviewsOctokit } from "./post-deps.js";
import { createReentry } from "./reentry.js";
import { newRunId } from "./run-id.js";
import type { SandboxReviewDeps } from "./run-sandbox-review.js";
import { createKvRunStore } from "./run-store.js";
import { sandboxRoot } from "./sbx-state.js";

/** How long one sandbox job may run before its wrapper kills it. */
export const JOB_BUDGET_SECONDS = 420;
const SESSION_TIMEOUT_MS = 15 * 60_000;
const CLAIM_TTL_SECONDS = 1200;
const BUNDLE_NAME = /^job-[0-9a-f]+\.mjs$/;

type Env = Record<string, string | undefined>;

/** The sandbox path runs only with tools on and a runner image set. */
export function sandboxEnabled(env: Env = process.env): boolean {
	return REVIEWER_TUNING.toolLoop && Boolean(env.RUNNER_IMAGE?.trim());
}

const warned = new Set<string>();
function warnOnce(message: string) {
	if (warned.has(message)) return;
	warned.add(message);
	console.warn(message);
}

/** The bundle named by `JOB_BUNDLE_PATH` (`job-<hash>.mjs`), where it goes in the sandbox and how to read it. Null, with a one-time warning saying why, when it is unset, misnamed or missing, which keeps the sandbox path off. */
export function jobBundle(
	root: string,
	env: Env = process.env,
): { entry: string; bundle: { content(): Promise<Uint8Array> } } | null {
	const path = env.JOB_BUNDLE_PATH?.trim();
	if (!path) {
		warnOnce("sandbox path off: JOB_BUNDLE_PATH is not set");
		return null;
	}
	const name = basename(path);
	if (!BUNDLE_NAME.test(name)) {
		warnOnce(`sandbox path off: ${name} is not a job-<hash>.mjs bundle name`);
		return null;
	}
	if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
		warnOnce(`sandbox path off: the job bundle ${name} does not exist`);
		return null;
	}
	return {
		entry: `${root}/bin/${name}`,
		bundle: { content: async () => new Uint8Array(await readFile(path)) },
	};
}

/** Provider keys the network policy injects, read from the orchestrator's environment only. */
export function providerKeys(env: Env = process.env): Record<string, string> {
	const providers = getConfigTree().providers;
	const keys: Record<string, string> = {};
	for (const provider of PROVIDER_NAMES) {
		const { apiKey } = resolveProviderCredentials(provider, env, providers);
		if (apiKey) keys[provider] = apiKey;
	}
	return keys;
}

interface AppLike {
	octokit: {
		request: (
			route: string,
			params: Record<string, unknown>,
		) => Promise<{ data: { token?: string; expires_at?: string } }>;
	};
}

export interface SandboxWiring {
	app: AppLike;
	octokit: ReviewsOctokit & {
		paginate<T>(route: string, params: Record<string, unknown>): Promise<T[]>;
	};
	config: AppConfig;
	message: ReviewRunMessage;
	kv: KvClient;
	loadOverrides(): Promise<{ overrides?: RepoOverrides; note?: string }>;
	diffOnly(): Promise<"reviewed" | "superseded">;
	requestStartedAtMs?: number;
	env?: Env;
	client?: SandboxClient;
	emit?: (event: SandboxEvent) => void;
}

/**
 * Builds the production dependencies of `runSandboxReview` for one message, or
 * null when the sandbox path is not configured (the caller then runs diff-only).
 * Real provider keys and the GitHub token live only in the policy's closure here.
 */
export function buildSandboxReviewDeps(
	wiring: SandboxWiring,
): SandboxReviewDeps | null {
	const env = wiring.env ?? process.env;
	if (!sandboxEnabled(env)) return null;
	const root = sandboxRoot();
	const found = jobBundle(root, env);
	if (!found) {
		console.warn(
			"sandbox path off: JOB_BUNDLE_PATH is not set to a job bundle",
		);
		return null;
	}
	const { config, message, kv, octokit } = wiring;
	const { owner, repo, pullNumber, runId } = message;
	const emit = wiring.emit ?? ((event) => console.log("sandbox event", event));
	const backendDeps: BackendDeps = {
		kv,
		client: wiring.client ?? createVercelSandboxClient(),
		clock: Date.now,
		sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
		emit,
		root,
		image: env.RUNNER_IMAGE?.trim(),
		sessionTimeoutMs: SESSION_TIMEOUT_MS,
		jobBudgetSeconds: JOB_BUDGET_SECONDS,
		jobEntry: found.entry,
		bundle: found.bundle,
		policy: {
			mintToken: githubTokenMinter(wiring.app, message.installationId),
			providerKeys: () => providerKeys(env),
		},
	};
	const backend = new SandboxBackend(backendDeps);
	const reentry = createReentry(config, message);
	const claimKey = reviewClaimKey(
		legacyProviderOf(config.reviewer),
		owner,
		repo,
		pullNumber,
		message.headSha,
	);
	return {
		backend,
		store: createKvRunStore(kv),
		post: createPostDeps({
			octokit,
			owner,
			repo,
			pullNumber,
			scheduleRescan: async (_runId, atMs) => {
				if (!(await reentry.at(atMs, "rescan")))
					throw new Error("could not schedule the duplicate re-scan");
			},
		}),
		reentry,
		claim: {
			acquire: () =>
				acquireReviewClaim(kv, claimKey, runId, CLAIM_TTL_SECONDS, {
					resume: true,
				}),
			renew: () => renewReviewClaim(kv, claimKey, runId, CLAIM_TTL_SECONDS),
			release: async () => {
				await releaseReviewClaim(kv, claimKey, runId);
			},
		},
		diffOnly: wiring.diffOnly,
		recordCheckRun: async (payload) => {
			await octokit.request("POST /repos/{owner}/{repo}/check-runs", payload);
		},
		prepare: createPrepare({
			octokit,
			config,
			loadOverrides: wiring.loadOverrides,
			jobBudgetMs: JOB_BUDGET_SECONDS * 1000,
			root,
			requestStartedAtMs: wiring.requestStartedAtMs,
		}),
		currentHead: async () => {
			const { data } = await octokit.request<{ head: { sha: string } }>(
				"GET /repos/{owner}/{repo}/pulls/{pull_number}",
				{ owner, repo, pull_number: pullNumber },
			);
			return data.head.sha;
		},
		refreshPolicy: (sandbox) => refreshPolicy(backend, sandbox),
		emit,
		clock: Date.now,
		sleep: backendDeps.sleep,
		leaseOwner: newRunId(),
		requestStartedAtMs: wiring.requestStartedAtMs,
		jobBudgetMs: JOB_BUDGET_SECONDS * 1000,
	};
}
