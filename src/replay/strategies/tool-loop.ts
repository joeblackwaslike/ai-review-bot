import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { computeAggregateCost, computeRepeatedCost } from "../../models.js";
import { type PullFile, TIER1_SKILLS } from "../../review.js";
import { isolatedEnv } from "../../reviewer-tools/git-env.js";
import { gitShowReader } from "../../reviewer-tools/git-show-reader.js";
import { AGENT_DEADLINE_MS } from "../../reviewer-tools/loop.js";
import type { ToolEnv } from "../../reviewer-tools/tool-set.js";
import type { SymbolBackend } from "../../reviewer-tools/types.js";
import { REVIEWER_TUNING } from "../../reviewer-tuning.js";
import type {
	CheckoutHandle,
	ReviewStrategy,
	StrategyInput,
} from "../strategy.js";
import {
	CHARS_PER_TOKEN,
	EXPECTED_COMPLETION_TOKENS,
	readSkillFile,
	runAuditStrategy,
	selectionFor,
	strategyA,
} from "./a.js";

const git = promisify(execFile);

/** Assumed growth of each agent's input once tool results accumulate over the loop; see docs/replay/tool-loop-cost-estimate.md. */
export const TOOL_LOOP_INPUT_FACTOR = 4;

/**
 * Agents dispatched per replayed round: the tier 1 skills, once. Replay hands the audit
 * pass a single file (the diff), and `batchFiles` in `src/audit.ts` never splits one file,
 * so there is exactly one batch.
 */
export const TOOL_LOOP_AGENTS_PER_ROUND = TIER1_SKILLS.length;

const lexicalOnly: SymbolBackend = {
	available: () => "unavailable",
	symbols: async () => [],
	find: async () => [],
	references: async () => [],
};

const renames = (files: PullFile[]): Map<string, string> =>
	new Map(
		files.flatMap((f): [string, string][] =>
			f.previous_filename ? [[f.filename, f.previous_filename]] : [],
		),
	);

async function addBaseWorktree(handle: CheckoutHandle): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "ai-review-base-"));
	try {
		await git("git", ["worktree", "add", "--detach", dir, handle.baseSha], {
			cwd: handle.path,
			env: isolatedEnv(),
		});
	} catch (err) {
		await rm(dir, { recursive: true, force: true });
		throw err;
	}
	return dir;
}

/**
 * Reviewer tools over a checkout of the PR head. The base side is a second worktree built
 * on first use and removed by the returned `dispose`. Symbols are lexical only: replay
 * does not start a language server.
 */
export function toolEnvForCheckout(
	handle: CheckoutHandle,
	files: PullFile[],
	signal?: AbortSignal,
): { env: ToolEnv; dispose: () => Promise<void> } {
	const renamed = renames(files);
	let base: Promise<string> | undefined;
	const env: ToolEnv = {
		blobs: gitShowReader(handle.path, handle),
		symbols: lexicalOnly,
		onToolError: (info) => console.log("tool_error", info),
		...(signal ? { signal } : {}),
		ws: {
			headRoot: handle.path,
			baseRoot: () => {
				base ??= addBaseWorktree(handle);
				return base;
			},
			renamedFrom: (path) => renamed.get(path),
			excluded: (path) => /(^|\/)\.git(\/|$)/.test(path),
			skippedPaths: [],
			trusted: false,
		},
	};
	const dispose = async () => {
		if (!base) return;
		const dir = await base.catch(() => undefined);
		if (!dir) return;
		await git("git", ["worktree", "remove", "--force", dir], {
			cwd: handle.path,
			env: isolatedEnv(),
		}).catch(() => undefined);
		await rm(dir, { recursive: true, force: true });
	};
	return { env, dispose };
}

let cachedVersion: string | undefined;
let cachedSkillChars: number | undefined;

function meanSkillChars(): number {
	cachedSkillChars ??=
		TIER1_SKILLS.reduce((sum, name) => sum + readSkillFile(name).length, 0) /
		TIER1_SKILLS.length;
	return cachedSkillChars;
}

/**
 * Strategy `a` with reviewer tools over a checkout of the PR head, with
 * `REVIEWER_TUNING.toolLoop` on for the duration of the run. Same agents, prompts and
 * model as `a`, so the paired comparison isolates the tools.
 */
export const strategyToolLoop: ReviewStrategy = {
	name: "tool-loop",
	get version() {
		cachedVersion ??= createHash("sha256")
			.update(JSON.stringify(["tool-loop", strategyA.version]))
			.digest("hex")
			.slice(0, 12);
		return cachedVersion;
	},
	needsCheckout: true,
	maxWallMs: AGENT_DEADLINE_MS + 60_000,
	notice:
		"replay uses lexical symbols only (no Serena), so a pass is not a result for the production tool set",
	estimateCost(input) {
		const promptChars = input.diff.length + meanSkillChars();
		return computeRepeatedCost(
			{
				promptTokens: (promptChars / CHARS_PER_TOKEN) * TOOL_LOOP_INPUT_FACTOR,
				completionTokens: EXPECTED_COMPLETION_TOKENS,
			},
			selectionFor(input).model,
			TIER1_SKILLS.length,
		);
	},
	/** Usage here is summed over every loop step of an agent, so no prompt-size tier is guessed: it is priced at the base rate. */
	actualCostUsd(input, usage) {
		const model = selectionFor(input).model;
		const entries = Object.values(usage);
		if (entries.length === 0) return undefined;
		let total = 0;
		for (const u of entries) {
			const cost = computeAggregateCost(u, model);
			if (cost === undefined) return undefined;
			total += cost;
		}
		return total;
	},
	async run(input: StrategyInput) {
		if (!input.checkout) throw new Error("tool-loop needs a checkout");
		const { env, dispose } = toolEnvForCheckout(
			input.checkout,
			input.files,
			input.signal,
		);
		const previous = REVIEWER_TUNING.toolLoop;
		REVIEWER_TUNING.toolLoop = true;
		try {
			const result = await runAuditStrategy(input, undefined, env);
			return { ...result, toolsAborted: input.signal.aborted };
		} finally {
			REVIEWER_TUNING.toolLoop = previous;
			await dispose();
		}
	},
};
