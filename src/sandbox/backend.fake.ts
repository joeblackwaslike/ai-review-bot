import { createFakeKv } from "../feedback/kv.fake.js";
import type { ProviderName } from "../providers/names.js";
import { type JobInput, JobInputSchema } from "../sandbox-job/protocol.js";
import { stagePricing, stageSource } from "../sandbox-job/stage-fixture.js";
import { toAgentStageInput } from "../sandbox-job/stage-input.js";
import {
	type BackendDeps,
	type RunInput,
	SandboxBackend,
	type SandboxEvent,
} from "./backend.js";
import { createFakeSandboxClient } from "./fake-client.js";

export const ROOT = "/vercel/sandbox/rb";
export const BUDGET_SECONDS = 420;

export function runInput(
	runId: string,
	repoId = 7,
	providers: ProviderName[] = ["anthropic"],
): RunInput {
	return {
		providers,
		runId,
		repoId,
		owner: "o",
		repo: "r",
		private: false,
		prNumber: 1,
		defaultBranch: "main",
		baseSha: "b".repeat(40),
		headSha: "a".repeat(40),
		mergeBase: null,
		trust: "trusted",
		trustedSha: null,
		excludePaths: [],
	};
}

export function jobInput(runId: string, repoId = 7): JobInput {
	return JobInputSchema.parse({
		version: 1,
		runId,
		pr: {
			number: 1,
			headSha: "a".repeat(40),
			baseSha: "b".repeat(40),
			trusted: true,
		},
		repo: {
			id: repoId,
			url: "https://github.com/o/r.git",
			defaultBranch: "main",
		},
		toolEnv: { home: "/h", root: ROOT, path: "/usr/bin" },
		budgets: { jobMs: BUDGET_SECONDS * 1000 },
		stage: JSON.parse(
			JSON.stringify(toAgentStageInput(stageSource, stagePricing)),
		),
	});
}

export function createHarness(overrides: Partial<BackendDeps> = {}) {
	const kv = createFakeKv();
	const client = createFakeSandboxClient();
	const events: SandboxEvent[] = [];
	const mints: string[] = [];
	const time = { now: Date.UTC(2026, 11, 5, 12) };
	const deps: BackendDeps = {
		kv,
		client,
		clock: () => time.now,
		sleep: async (ms) => {
			time.now += ms;
		},
		emit: (event) => {
			events.push(event);
		},
		root: ROOT,
		sessionTimeoutMs: 600_000,
		jobBudgetSeconds: BUDGET_SECONDS,
		jobEntry: `${ROOT}/bin/job-test.mjs`,
		waitMs: 10,
		maxAttempts: 3,
		killGraceMs: 0,
		policy: {
			async mintToken(repo) {
				mints.push(repo);
				return `ghs_minted_${mints.length}`;
			},
			providerKeys: () => ({
				anthropic: "sk-ant-secret",
				openai: "sk-oai-secret",
				google: "sk-goog-secret",
			}),
		},
		...overrides,
	};
	return {
		kv,
		client,
		events,
		mints,
		time,
		deps,
		backend: new SandboxBackend(deps),
	};
}
