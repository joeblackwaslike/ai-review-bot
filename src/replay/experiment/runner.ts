import type { Ledger } from "../../ledger/types.js";
import type { PullFile } from "../../review.js";
import { routeReviewerModel } from "../../router.js";
import {
	isCheckoutUnavailable,
	withCheckout as realWithCheckout,
} from "../checkout.js";
import { requireCost, roundCostUsd } from "../cost.js";
import { freezeFixture } from "../frozen.js";
import { routerContext } from "../live-wiring.js";
import type { runStrategy as runStrategyFn } from "../run-strategy.js";
import type {
	ReviewStrategy,
	StrategyInput,
	StrategyResult,
	ToolCallRecord,
} from "../strategy.js";
import { ledgerForRound } from "../trace.js";
import {
	fixtureFamily,
	fixtureReviewer,
	type LabelFile,
	type Provider,
	type ReplayFixture,
	type Round,
} from "../types.js";
import { mulberry32 } from "./bootstrap.js";
import type { ExperimentPlan } from "./plan.js";
import {
	isSpendMatched,
	TRIAGE_CALL_PREFIX,
	TRIAGE_USAGE_KEY,
} from "./spend-matched-names.js";
import type { CellKey, CellRecord, ResultsStore } from "./store.js";

export interface LoadedFixture {
	fixture: ReplayFixture;
	labels: LabelFile;
	fetchDiff: (
		round: Round,
	) => Promise<{ diff: string; files: PullFile[]; approximate: boolean }>;
}

export interface RunnerDeps {
	registry: (name: string) => ReviewStrategy;
	fixtures: Record<string, LoadedFixture>;
	runStrategy: typeof runStrategyFn;
	store: Pick<ResultsStore, "append" | "hasCell" | "readAll">;
	now: () => Date;
	withCheckout?: typeof realWithCheckout | undefined;
	modelFor?: ((input: StrategyInput) => string) | undefined;
	out?: ((s: string) => void) | undefined;
}

export interface PlannedCell {
	strategy: string;
	fixtureId: string;
	round: number;
	trial: number;
}

export interface GridPlan {
	cells: PlannedCell[];
	estimate: Record<Provider, number>;
	caps: { maxAnthropicUsd: number; maxOpenAiUsd: number; perCellUsd: number };
}

export interface GridReport {
	ran: number;
	skippedExisting: number;
	missing: PlannedCell[];
	overCellCap: PlannedCell[];
	refused: PlannedCell[];
	unavailable: PlannedCell[];
	/** `reservedUsd` is the cell's estimate, counted against the cap because a thrown run reports no usage. */
	/** Spend past the budget the strategy was given; `a` cannot be capped mid-run. */
	overCap: (PlannedCell & { allowedUsd: number; actualUsd: number })[];
	failed: (PlannedCell & { error: string; reservedUsd: number })[];
	spentUsd: Record<Provider, number>;
	partial: boolean;
}

const A = "a";

export function shuffled<T>(items: T[], seed: string): T[] {
	const out = [...items];
	const rand = mulberry32(seed);
	for (let i = out.length - 1; i > 0; i--) {
		const j = Math.floor(rand() * (i + 1));
		[out[i], out[j]] = [out[j] as T, out[i] as T];
	}
	return out;
}

export function resolveStrategies(
	plan: ExperimentPlan,
	deps: RunnerDeps,
): ReviewStrategy[] {
	const resolved = plan.strategies.map((p) => {
		const s = deps.registry(p.name);
		if (s.version !== p.version)
			throw new Error(
				`strategy ${p.name} version ${s.version} differs from the plan's ${p.version}`,
			);
		return s;
	});
	const spendMatched = resolved.find((s) => isSpendMatched(s.name));
	if (spendMatched && !resolved.some((s) => s.name === A))
		throw new Error(
			`strategy "${spendMatched.name}" requires "${A}" in the same plan`,
		);
	const rank = (s: ReviewStrategy) => (isSpendMatched(s.name) ? 1 : 0);
	return [...resolved].sort((x, y) => rank(x) - rank(y));
}

const unitKey = (u: Omit<PlannedCell, "strategy">) =>
	`${u.fixtureId}\u0000${u.round}\u0000${u.trial}`;

function unitsOf(plan: ExperimentPlan, deps: RunnerDeps) {
	const units: Omit<PlannedCell, "strategy">[] = [];
	for (const f of [...plan.fixtures].sort((a, b) => (a.id < b.id ? -1 : 1))) {
		const loaded = deps.fixtures[f.id];
		if (!loaded) throw new Error(`fixture not loaded: ${f.id}`);
		for (const r of loaded.fixture.rounds)
			for (let trial = 0; trial < plan.trials; trial++)
				units.push({ fixtureId: f.id, round: r.index, trial });
	}
	return shuffled(units, plan.seed);
}

export class InputBuilder {
	private readonly diffs = new Map<
		string,
		Promise<Awaited<ReturnType<LoadedFixture["fetchDiff"]>>>
	>();

	constructor(private readonly deps: RunnerDeps) {}

	async build(
		fixtureId: string,
		roundIndex: number,
		plan: ExperimentPlan,
		extra: { spendTargetUsd?: number | undefined; ledger?: Ledger | undefined },
	): Promise<{ input: StrategyInput; round: Round; loaded: LoadedFixture }> {
		const loaded = this.deps.fixtures[fixtureId] as LoadedFixture;
		const round = loaded.fixture.rounds.find(
			(r) => r.index === roundIndex,
		) as Round;
		const id = `${fixtureId}\u0000${roundIndex}`;
		let pending = this.diffs.get(id);
		if (!pending) {
			pending = loaded.fetchDiff(round);
			this.diffs.set(id, pending);
		}
		const d = await pending;
		const input: StrategyInput = {
			fixture: freezeFixture(loaded.fixture, roundIndex),
			round: { ...round, claims: [], trace: undefined },
			diff: d.diff,
			files: d.files,
			approximateDiff: d.approximate,
			checkout: null,
			history: {
				ledger:
					extra.ledger ?? ledgerForRound(loaded.fixture, loaded.labels, round),
			},
			budget: {
				maxUsd: plan.budgets.perCellUsd,
				maxWallMs: plan.budgets.perCellWallMs,
			},
			signal: AbortSignal.timeout(plan.budgets.perCellWallMs),
			...(extra.spendTargetUsd !== undefined
				? {
						spendTargetUsd: extra.spendTargetUsd,
						tolerance: plan.a0Tolerance,
					}
				: {}),
		};
		return { input, round, loaded };
	}
}

export const capFor = (plan: ExperimentPlan, p: Provider): number =>
	p === "anthropic" ? plan.budgets.maxAnthropicUsd : plan.budgets.maxOpenAiUsd;

const splitOfFixture = (plan: ExperimentPlan, id: string) =>
	plan.fixtures.find((f) => f.id === id)?.split;

export const refusedOpenAi = (plan: ExperimentPlan, id: string, p: Provider) =>
	p === "openai" && splitOfFixture(plan, id) !== "test";

export interface ExecuteCellArgs {
	strategy: ReviewStrategy;
	input: StrategyInput;
	loaded: LoadedFixture;
	round: Round;
	provider: Provider;
	key: CellKey;
	allowedUsd: number;
	plan: ExperimentPlan;
	deps: RunnerDeps;
	planHashValue: string;
	modelFor: (input: StrategyInput) => string;
	checkoutFor: typeof realWithCheckout;
}

/** Charges a cell to the provider caps: each triage call to its own provider, the rest to the cell's. */
export function chargeCell(
	spentUsd: Record<Provider, number>,
	provider: Provider,
	costUsd: number,
	toolCalls: readonly ToolCallRecord[],
): void {
	let rest = costUsd;
	for (const t of toolCalls) {
		if (!t.name.startsWith(TRIAGE_CALL_PREFIX) || !t.provider) continue;
		spentUsd[t.provider] += t.costUsd;
		rest -= t.costUsd;
	}
	spentUsd[provider] += rest;
}

export async function executeCell(
	a: ExecuteCellArgs,
): Promise<"unavailable" | { record: CellRecord; result: StrategyResult }> {
	const { strategy: s, input, loaded, round } = a;
	const run = (i: StrategyInput) => a.deps.runStrategy(s, i);
	const ran = s.needsCheckout
		? await a.checkoutFor(
				{
					owner: loaded.fixture.owner,
					repo: loaded.fixture.repo,
					baseSha: round.mergeBase ?? round.baseSha,
					headSha: round.headSha,
				},
				(handle) => run({ ...input, checkout: handle }),
			)
		: await run(input);
	if (isCheckoutUnavailable(ran)) return "unavailable";
	const { [TRIAGE_USAGE_KEY]: _triage, ...reviewerUsage } = ran.usage;
	const triageUsd = ran.toolCalls
		.filter((t) => t.name.startsWith(TRIAGE_CALL_PREFIX))
		.reduce((sum, t) => sum + t.costUsd, 0);
	const costUsd =
		requireCost(
			roundCostUsd(reviewerUsage, a.modelFor(input)),
			a.modelFor(input),
		) + triageUsd;
	const overCap =
		costUsd > a.allowedUsd + 1e-9
			? { allowedUsd: a.allowedUsd, actualUsd: costUsd }
			: undefined;
	const record: CellRecord = {
		key: a.key,
		provider: a.provider,
		planHash: a.planHashValue,
		at: a.deps.now().toISOString(),
		costUsd,
		fitIn210s: ran.wallMs <= a.plan.thresholds.hostedFitSeconds * 1000,
		failedAttempts: ran.spend?.failedAttempts ?? 0,
		cacheTemperature: "unknown",
		...(overCap ? { overCap } : {}),
		result: {
			findings: ran.findings,
			candidates: ran.candidates,
			posted: ran.posted,
			agentReviews: ran.agentReviews,
			usage: ran.usage,
			toolCalls: ran.toolCalls,
			wallMs: ran.wallMs,
			spend: ran.spend,
		},
	};
	return { record, result: ran };
}

export async function planGrid(
	plan: ExperimentPlan,
	deps: RunnerDeps,
): Promise<GridPlan> {
	const strategies = resolveStrategies(plan, deps);
	const builder = new InputBuilder(deps);
	const cells: PlannedCell[] = [];
	const estimate: Record<Provider, number> = { anthropic: 0, openai: 0 };
	for (const u of unitsOf(plan, deps)) {
		const provider = fixtureFamily(
			(deps.fixtures[u.fixtureId] as LoadedFixture).fixture,
		);
		if (!plan.providers.includes(provider)) continue;
		if (refusedOpenAi(plan, u.fixtureId, provider)) continue;
		let aEstimate: number | undefined;
		for (const s of strategies) {
			const { input } = await builder.build(u.fixtureId, u.round, plan, {
				spendTargetUsd: isSpendMatched(s.name) ? aEstimate : undefined,
			});
			const e = requireCost(s.estimateCost(input), `strategy ${s.name}`);
			if (s.name === A) aEstimate = e;
			estimate[provider] += e;
			cells.push({ strategy: s.name, ...u });
		}
	}
	return {
		cells,
		estimate,
		caps: {
			maxAnthropicUsd: plan.budgets.maxAnthropicUsd,
			maxOpenAiUsd: plan.budgets.maxOpenAiUsd,
			perCellUsd: plan.budgets.perCellUsd,
		},
	};
}

export async function runGrid(
	plan: ExperimentPlan,
	deps: RunnerDeps,
	planHashValue = "",
): Promise<GridReport> {
	const out =
		deps.out ??
		((s: string) => {
			console.log(s);
		});
	const strategies = resolveStrategies(plan, deps);
	const builder = new InputBuilder(deps);
	const checkoutFor = deps.withCheckout ?? realWithCheckout;
	const modelFor =
		deps.modelFor ??
		((i: StrategyInput) =>
			routeReviewerModel(routerContext(i.files), fixtureReviewer(i.fixture))
				.selection.model);

	const stored = deps.store.readAll().records;
	const spentUsd: Record<Provider, number> = { anthropic: 0, openai: 0 };
	for (const r of stored)
		chargeCell(spentUsd, r.provider, r.costUsd, r.result?.toolCalls ?? []);
	const report: GridReport = {
		ran: 0,
		skippedExisting: 0,
		missing: [],
		overCellCap: [],
		overCap: [],
		refused: [],
		unavailable: [],
		failed: [],
		spentUsd,
		partial: false,
	};
	for (const r of stored)
		if (r.overCap)
			report.overCap.push({
				strategy: r.key.strategy,
				fixtureId: r.key.fixtureId,
				round: r.key.round,
				trial: r.key.trial,
				...r.overCap,
			});
	const stopped = new Set<Provider>();

	for (const u of unitsOf(plan, deps)) {
		const loaded = deps.fixtures[u.fixtureId] as LoadedFixture;
		const provider = fixtureFamily(loaded.fixture);
		if (!plan.providers.includes(provider)) continue;
		let aCost: number | undefined;

		for (const s of strategies) {
			const cell: PlannedCell = { strategy: s.name, ...u };
			const key: CellKey = {
				strategy: s.name,
				version: s.version,
				fixtureId: u.fixtureId,
				round: u.round,
				trial: u.trial,
			};
			if (refusedOpenAi(plan, u.fixtureId, provider)) {
				report.refused.push(cell);
				continue;
			}
			if (deps.store.hasCell(key)) {
				report.skippedExisting++;
				if (s.name === A)
					aCost = stored.find(
						(r) => unitKey({ ...r.key }) === unitKey(u) && r.key.strategy === A,
					)?.costUsd;
				continue;
			}
			if (
				stopped.has(provider) ||
				(isSpendMatched(s.name) && aCost === undefined)
			) {
				report.missing.push(cell);
				continue;
			}

			const { input, round } = await builder.build(u.fixtureId, u.round, plan, {
				spendTargetUsd: isSpendMatched(s.name) ? aCost : undefined,
			});
			const estimate = requireCost(s.estimateCost(input), `strategy ${s.name}`);
			if (!Number.isFinite(estimate) || estimate < 0)
				throw new Error(`invalid cost estimate ${estimate} for ${s.name}`);
			if (estimate > plan.budgets.perCellUsd) {
				report.overCellCap.push(cell);
				continue;
			}
			if (spentUsd[provider] + estimate > capFor(plan, provider)) {
				stopped.add(provider);
				out(
					`experiment: ${provider} cap $${capFor(plan, provider).toFixed(2)} reached; stopping`,
				);
				report.missing.push(cell);
				continue;
			}

			const allowedUsd = Math.min(
				plan.budgets.perCellUsd,
				capFor(plan, provider) - spentUsd[provider],
			);
			input.budget = { ...input.budget, maxUsd: allowedUsd };
			try {
				const done = await executeCell({
					strategy: s,
					input,
					loaded,
					round,
					provider,
					key,
					allowedUsd,
					plan,
					deps,
					planHashValue,
					modelFor,
					checkoutFor,
				});
				if (done === "unavailable") {
					report.unavailable.push(cell);
					continue;
				}
				chargeCell(
					spentUsd,
					provider,
					done.record.costUsd,
					done.result.toolCalls,
				);
				if (s.name === A) aCost = done.record.costUsd;
				if (done.record.overCap)
					report.overCap.push({ ...cell, ...done.record.overCap });
				deps.store.append(done.record);
				report.ran++;
			} catch (error) {
				spentUsd[provider] += estimate;
				report.failed.push({
					...cell,
					reservedUsd: estimate,
					error: error instanceof Error ? error.message : String(error),
				});
			}
		}
	}

	report.partial =
		report.missing.length > 0 ||
		report.overCellCap.length > 0 ||
		report.overCap.length > 0 ||
		report.unavailable.length > 0 ||
		report.failed.length > 0;
	return report;
}
