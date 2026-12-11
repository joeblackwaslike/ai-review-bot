import { existsSync } from "node:fs";
import {
	chmod,
	mkdir,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type LegacyProvider,
	type ReviewerId,
	reviewerFromLegacy,
} from "../reviewer-id.js";
import type { AgentRunEvent } from "../reviewer-tools/loop.js";
import { listReviewerIds, missingProviderKeys } from "../reviewers.js";
import type { ModelSelection } from "../router.js";
import { adaptiveReport } from "./adaptive-report.js";
import { isCurrentVerdict } from "./adjudication/adjudicate.js";
import { VerdictCache } from "./adjudication/cache.js";
import { runResultsAdjudication } from "./adjudication/from-results.js";
import { possibleFirstModels } from "./adjudication/judge.js";
import {
	type AdjudicationJudges,
	DEFAULT_MAX_ANTHROPIC,
	DEFAULT_MAX_OPENAI,
	runAdjudication,
} from "./adjudication/run.js";
import { claimKey, snapshotId } from "./adjudication/snapshot.js";
import { formatAgentRunTable } from "./agent-run-table.js";
import { listHeadTree } from "./checkout.js";
import { fixtureId } from "./claims.js";
import {
	type ClassFile,
	formatClassReport,
	summarizeClasses,
} from "./classify.js";
import {
	defaultPlanFile,
	type ExperimentDeps,
	type ExperimentMode,
	realExperimentDeps,
	runExperiment,
} from "./experiment/command.js";
import { writeSeedGate } from "./experiment/seed-gates.js";
import { defaultExperimentsDir } from "./experiment/store.js";
import { filterMargin, formatMargin } from "./filter-margin.js";
import { type GhClient, ghCli } from "./gh.js";
import { checkClean, checkRecall } from "./guard.js";
import {
	formatInvestigation,
	investigateJoin,
	type JoinJudge,
	modelJudge,
} from "./join-investigation.js";
import { labelFixture } from "./label.js";
import {
	InvalidEstimateError,
	type LiveReport,
	LiveRunError,
	runLiveTier,
} from "./live.js";
import { buildLiveWiring as defaultLiveWiring } from "./live-wiring.js";
import { computeMetrics, formatReport } from "./metrics.js";
import { type ReplayPipeline, todaysCodePipeline } from "./pipeline.js";
import { recordPr } from "./record.js";
import { replayFixture } from "./replay.js";
import { checkSeeds, planSeeds, runSeedsWithStrategy } from "./seeds/run.js";
import { registerBuiltinStrategies } from "./strategies/index.js";
import {
	getStrategy,
	type ReviewStrategy,
	UnknownStrategyError,
} from "./strategy.js";
import {
	type GateRun,
	runGate,
	saveGateRun,
	saveRunProblem,
} from "./tool-loop-gate.js";
import {
	fixtureReviewer,
	type LabelFile,
	type ReplayFixture,
} from "./types.js";

export interface ReplayDeps {
	client?: GhClient | undefined;
	fixturesDir?: string | undefined;
	out?: ((s: string) => void) | undefined;
	pipeline?: ReplayPipeline | undefined;
	liveWiring?: typeof defaultLiveWiring | undefined;
	/** Builds the judge for a model family; the default resolves real credentials. */
	joinJudge?: ((family: LegacyProvider) => Promise<JoinJudge>) | undefined;
	/** Judges for `--adjudicate`; the default builds real models only after `--plan` is ruled out. */
	adjudicationJudges?:
		| (AdjudicationJudges | (() => Promise<AdjudicationJudges>))
		| undefined;
	adjudicationDir?: string | undefined;
	/** Seed root for `--seeds`; defaults to the committed seeds. */
	seedsRoot?: string | undefined;
	/** Experiments root for `--gate-plan`; defaults to `defaultExperimentsDir()`. */
	experimentsDir?: string | undefined;
	experiment?: ExperimentDeps | undefined;
	/** Lists the files of a head commit for `--gate`; defaults to `git ls-tree` in the cached clone. */
	listHeadTree?: (
		owner: string,
		repo: string,
		headSha: string,
	) => Promise<string[]>;
}

interface ParsedArgs {
	record?: string | undefined;
	reviewer?: ReviewerId | undefined;
	as?: ReviewerId | undefined;
	bot?: string | undefined;
	fixtures?: string | undefined;
	live?: boolean | undefined;
	rounds?: number | undefined;
	maxCost?: number | undefined;
	saveTrace?: boolean | undefined;
	heldOut?: boolean | undefined;
	expectClean?: boolean | undefined;
	strategy?: string | undefined;
	gatePlan?: string | undefined;
	investigateJoin?: string | undefined;
	adjudicate?: string | undefined;
	adjudicateResults?: boolean | undefined;
	maxAnthropic?: number | undefined;
	maxOpenai?: number | undefined;
	plan?: boolean | undefined;
	audit?: boolean | undefined;
	seeds?: boolean | undefined;
	check?: boolean | undefined;
	experiment?: ExperimentMode | undefined;
	planFile?: string | undefined;
	final?: boolean | undefined;
	allowCheckout?: boolean | undefined;
	saveRun?: string | undefined;
	gate?: string | undefined;
}

const USAGE = [
	"Usage:",
	"  ai-review replay [--fixtures <dir>]",
	"  ai-review replay --record <pr-url> (--reviewer <id> | --provider anthropic|openai) --bot <login> [--held-out] [--expect-clean] [--fixtures <dir>]",
	"  ai-review replay --live [--rounds <n>] [--max-cost <usd>] [--reviewer <id>] [--as <reviewer>] [--strategy <name>] [--allow-checkout] [--save-run <file>] [--save-trace] [--fixtures <dir>]",
	"  ai-review replay --gate <baseline-run.json>,<tool-loop-run.json> [--fixtures <dir>]",
	"  ai-review replay --investigate-join <fixture-id> [--fixtures <dir>]",
	"  ai-review replay --seeds [--check | --plan [--strategy <name>] | --strategy <name> --max-cost <usd> [--gate-plan <hash>]]",
	"  ai-review replay --experiment plan|run|score [--plan-file <path>] [--fixtures <dir>]  (--final is for score only)",
	"  ai-review replay --adjudicate <fixture-id> [--max-anthropic <n>] [--max-openai <n>] [--plan | --audit] [--fixtures <dir>]",
	"  ai-review replay --adjudicate-results [--plan-file <path>] [--max-anthropic <n>] [--max-openai <n>] [--plan] [--fixtures <dir>]",
].join("\n");

const PR_URL = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)\/?$/;
const GH_NAME = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const FIXTURE_FILE = /^(?!.*\.(labels(\.proposed)?|classes)\.json$).+\.json$/;

export function defaultFixturesDir(fromUrl: string): string {
	let dir = dirname(fileURLToPath(fromUrl));
	for (;;) {
		if (existsSync(join(dir, "package.json")))
			return join(dir, "src", "replay", "fixtures");
		const parent = dirname(dir);
		if (parent === dir) return join(process.cwd(), "src", "replay", "fixtures");
		dir = parent;
	}
}

function parseArgs(args: string[]): ParsedArgs | null {
	const parsed: ParsedArgs = {};
	let legacy: string | undefined;
	for (let i = 0; i < args.length; i++) {
		const flag = args[i];
		const value = args[i + 1];
		if (flag === "--live") {
			parsed.live = true;
			continue;
		}
		if (flag === "--save-trace") {
			parsed.saveTrace = true;
			continue;
		}
		if (flag === "--held-out") {
			parsed.heldOut = true;
			continue;
		}
		if (flag === "--expect-clean") {
			parsed.expectClean = true;
			continue;
		}
		if (flag === "--allow-checkout") {
			parsed.allowCheckout = true;
			continue;
		}
		if (flag === "--final") {
			parsed.final = true;
			continue;
		}
		if (flag === "--experiment") {
			if (value !== "plan" && value !== "run" && value !== "score") return null;
			parsed.experiment = value;
			i++;
			continue;
		}
		if (flag === "--plan-file") {
			if (value === undefined || value.startsWith("--")) return null;
			parsed.planFile = value;
			i++;
			continue;
		}
		if (flag === "--adjudicate-results") {
			parsed.adjudicateResults = true;
			continue;
		}
		if (flag === "--seeds" || flag === "--check") {
			parsed[flag === "--seeds" ? "seeds" : "check"] = true;
			continue;
		}
		if (flag === "--plan" || flag === "--audit") {
			parsed[flag === "--plan" ? "plan" : "audit"] = true;
			continue;
		}
		if (flag === "--max-anthropic" || flag === "--max-openai") {
			const n = Number(value);
			if (value === undefined || !Number.isInteger(n) || n < 0) return null;
			if (flag === "--max-anthropic") parsed.maxAnthropic = n;
			else parsed.maxOpenai = n;
			i++;
			continue;
		}
		if (flag === "--rounds" || flag === "--max-cost") {
			const n = Number(value);
			if (value === undefined || !Number.isFinite(n) || n <= 0) return null;
			if (flag === "--rounds") {
				if (!Number.isInteger(n)) return null;
				parsed.rounds = n;
			} else parsed.maxCost = n;
			i++;
			continue;
		}
		if (
			(flag === "--record" ||
				flag === "--strategy" ||
				flag === "--gate-plan" ||
				flag === "--save-run" ||
				flag === "--gate" ||
				flag === "--investigate-join" ||
				flag === "--adjudicate" ||
				flag === "--provider" ||
				flag === "--reviewer" ||
				flag === "--as" ||
				flag === "--bot" ||
				flag === "--fixtures") &&
			(value === undefined || value.startsWith("--"))
		)
			return null;
		if (flag === "--record") parsed.record = value;
		else if (flag === "--strategy") parsed.strategy = value;
		else if (flag === "--gate-plan") parsed.gatePlan = value;
		else if (flag === "--save-run") parsed.saveRun = value;
		else if (flag === "--gate") parsed.gate = value;
		else if (flag === "--investigate-join") parsed.investigateJoin = value;
		else if (flag === "--adjudicate") parsed.adjudicate = value;
		else if (flag === "--bot") parsed.bot = value;
		else if (flag === "--as") {
			if (value === "") return null;
			parsed.as = value;
		} else if (flag === "--fixtures") parsed.fixtures = value;
		else if (flag === "--provider") {
			if (value !== "anthropic" && value !== "openai") return null;
			legacy = value;
		} else if (flag === "--reviewer") parsed.reviewer = value;
		else return null;
		i++;
	}
	if (parsed.reviewer !== undefined && legacy !== undefined) return null;
	if (legacy !== undefined) parsed.reviewer = reviewerFromLegacy(legacy);
	return parsed;
}

function hasConfirmed(labels: LabelFile): boolean {
	return (
		labels.labels.some((l) => l.confirmed) ||
		labels.repeatPairs.some((p) => p.confirmed)
	);
}

async function record(
	p: ParsedArgs,
	dir: string,
	client: GhClient,
	out: (s: string) => void,
): Promise<number> {
	const m = p.record?.match(PR_URL);
	if (!m || !p.reviewer || !p.bot) {
		out(USAGE);
		return 2;
	}
	if (!GH_NAME.test(m[1] as string) || !GH_NAME.test(m[2] as string)) {
		out("invalid owner or repo name in URL");
		return 2;
	}
	try {
		return await writeRecording(m, p, dir, client, out);
	} catch (error) {
		out(
			`record failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}
}

async function writeRecording(
	m: RegExpMatchArray,
	p: ParsedArgs,
	dir: string,
	client: GhClient,
	out: (s: string) => void,
): Promise<number> {
	const fixture = await recordPr(client, {
		owner: m[1] as string,
		repo: m[2] as string,
		pull: Number(m[3]),
		reviewer: p.reviewer as string,
		botLogin: p.bot as string,
	});
	const id = fixtureId(fixture);
	const fixturePath = join(dir, `${id}.json`);
	if (existsSync(fixturePath)) {
		const prior = JSON.parse(
			await readFile(fixturePath, "utf8"),
		) as ReplayFixture;
		if (prior.heldOut) fixture.heldOut = true;
		if (prior.expect) fixture.expect = prior.expect;
		if (prior.rounds.some((r) => r.trace))
			out(
				`dropped saved traces for ${id}; rerun replay --live --save-trace to restore them`,
			);
	}
	if (p.heldOut) fixture.heldOut = true;
	if (p.expectClean) fixture.expect = { clean: true };
	const labelsPath = join(dir, `${id}.labels.json`);
	let target = labelsPath;
	if (existsSync(labelsPath)) {
		let existing: LabelFile;
		try {
			existing = JSON.parse(await readFile(labelsPath, "utf8")) as LabelFile;
		} catch (error) {
			throw new Error(
				`cannot read existing labels ${labelsPath}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		if (hasConfirmed(existing))
			target = join(dir, `${id}.labels.proposed.json`);
	}
	await mkdir(dir, { recursive: true });
	await writeFile(fixturePath, `${JSON.stringify(fixture, null, 2)}\n`);
	await writeFile(
		target,
		`${JSON.stringify(labelFixture(fixture), null, 2)}\n`,
	);
	out(`recorded ${id} (${fixture.rounds.length} rounds) -> ${target}`);
	return 0;
}

const FIXTURE_ID = /^[A-Za-z0-9._-]+$/;
const PLAN_HASH = /^[0-9a-f]{16}$/;

const JUDGE_MODELS: Record<LegacyProvider, ModelSelection> = {
	anthropic: {
		provider: "anthropic",
		model: "claude-sonnet-5-5",
		effort: "medium",
	},
	openai: { provider: "openai", model: "gpt-6.1-sol", effort: "low" },
};

async function realJoinJudge(family: LegacyProvider): Promise<JoinJudge> {
	const { resolveAuth } = await import("../auth.js");
	return modelJudge(JUDGE_MODELS[family], await resolveAuth(family));
}

async function investigate(
	p: ParsedArgs,
	dir: string,
	client: GhClient,
	out: (s: string) => void,
	makeJudge: (family: LegacyProvider) => Promise<JoinJudge>,
): Promise<number> {
	const id = p.investigateJoin as string;
	const fixturePath = join(dir, `${id}.json`);
	const labelsPath = join(dir, `${id}.labels.json`);
	if (!existsSync(fixturePath) || !existsSync(labelsPath)) {
		out(`no fixture or labels for ${id} in ${dir}`);
		return 1;
	}
	const fixture = JSON.parse(
		await readFile(fixturePath, "utf8"),
	) as ReplayFixture;
	const labels = JSON.parse(await readFile(labelsPath, "utf8")) as LabelFile;
	const family: LegacyProvider =
		fixture.provider === "anthropic" ? "openai" : "anthropic";
	const { fetchDiff } = defaultLiveWiring(fixture, client);
	const diffs = new Map<number, ReturnType<typeof fetchDiff>>();
	const diffFor = (round: (typeof fixture.rounds)[number]) => {
		let pending = diffs.get(round.index);
		if (!pending) {
			pending = fetchDiff(round);
			diffs.set(round.index, pending);
		}
		return pending;
	};
	try {
		const result = await investigateJoin({
			fixture,
			labels,
			judge: await makeJudge(family),
			judgeFamily: family,
			evidenceFor: async (path, roundIndex) => {
				const round = fixture.rounds.find((r) => r.index === roundIndex);
				if (!round) return "";
				try {
					const { files } = await diffFor(round);
					return files.find((f) => f.filename === path)?.patch ?? "";
				} catch (error) {
					return `(diff unavailable: ${error instanceof Error ? error.message : String(error)})`;
				}
			},
		});
		out(formatInvestigation(id, result));
		out(
			`judge: ${family} (${JUDGE_MODELS[family].model}); single-provider judgement, not confirmed by a second model family`,
		);
		return 0;
	} catch (error) {
		out(
			`join investigation failed: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 1;
	}
}

async function printClassReport(
	dir: string,
	out: (s: string) => void,
): Promise<ClassFile[]> {
	const names = (await readdir(dir)).filter((n) => n.endsWith(".classes.json"));
	if (names.length === 0) return [];
	const files: ClassFile[] = [];
	let rejectedTotal = 0;
	let unadjudicatedLabels = 0;
	let repeats = 0;
	for (const name of names.sort()) {
		const file = JSON.parse(
			await readFile(join(dir, name), "utf8"),
		) as ClassFile;
		const labelsPath = join(dir, `${file.fixtureId}.labels.json`);
		if (!existsSync(labelsPath)) {
			out(`${name}: skipped: no labels file (${file.fixtureId}.labels.json)`);
			continue;
		}
		files.push(file);
		const labels = JSON.parse(await readFile(labelsPath, "utf8")) as LabelFile;
		const later = new Set(labels.repeatPairs.map((p) => p.later));
		for (const l of labels.labels) {
			if (l.label === "rejected") {
				rejectedTotal++;
				if (later.has(l.claimId)) repeats++;
			} else if (l.label === "unadjudicated") unadjudicatedLabels++;
		}
	}
	if (files.length === 0) return files;
	out(
		formatClassReport(
			summarizeClasses(files, rejectedTotal, unadjudicatedLabels, repeats),
		),
	);
	return files;
}

async function replayAll(
	dir: string,
	pipeline: ReplayPipeline,
	out: (s: string) => void,
	adjudicationDir?: string,
): Promise<number> {
	const files = existsSync(dir)
		? (await readdir(dir)).filter((n) => FIXTURE_FILE.test(n)).sort()
		: [];
	if (files.length === 0) {
		out(`no fixtures found in ${dir}; record some with --record`);
		return 1;
	}
	const metrics = [];
	const ids: string[] = [];
	const loaded: { fixture: ReplayFixture; labels: LabelFile }[] = [];
	let failed = false;
	for (const name of files) {
		const f = JSON.parse(
			await readFile(join(dir, name), "utf8"),
		) as ReplayFixture;
		const id = fixtureId(f);
		const labelsPath = join(dir, `${id}.labels.json`);
		if (!existsSync(labelsPath)) {
			out(`${id}: missing ${id}.labels.json (run --record first)`);
			failed = true;
			continue;
		}
		const labels = JSON.parse(await readFile(labelsPath, "utf8")) as LabelFile;
		const result = replayFixture(f, labels, pipeline);
		const guard = checkRecall(f, labels, result);
		metrics.push(computeMetrics(f, labels, result));
		loaded.push({ fixture: f, labels });
		ids.push(id);
		for (const w of guard.warnings) out(`warning ${id}: ${w}`);
		for (const e of guard.failures) out(`FAIL ${id}: ${e}`);
		if (guard.failures.length > 0) failed = true;
	}
	const clean = checkClean(loaded.map((l) => l.fixture));
	for (const id of clean.unchecked)
		out(`warning ${id}: clean fixture has no trace`);
	for (const v of clean.violations)
		out(`FAIL ${v}: clean fixture posted findings`);
	if (clean.violations.length > 0) failed = true;
	if (metrics.length > 0) out(formatReport(metrics, ids));
	const classFiles = await printClassReport(dir, out);
	if (classFiles.length > 0) {
		const covered = loaded.filter((l) =>
			classFiles.some((c) => c.fixtureId === l.labels.fixtureId),
		);
		out(
			formatMargin(
				filterMargin(
					covered.map((l) => l.fixture),
					covered.map((l) => l.labels),
					classFiles,
				),
			),
		);
	}
	printAdaptiveReport(loaded, out, adjudicationDir);
	out(`replayed ${metrics.length} fixture${metrics.length === 1 ? "" : "s"}`);
	return failed ? 1 : 0;
}

function printAdaptiveReport(
	loaded: { fixture: ReplayFixture; labels: LabelFile }[],
	out: (s: string) => void,
	adjudicationDir?: string,
): void {
	const traced = loaded.filter((l) => l.fixture.rounds.some((r) => r.trace));
	if (traced.length === 0) return;
	const cache = new VerdictCache(adjudicationDir);
	out(
		adaptiveReport(
			traced.map(({ fixture, labels }) => {
				const snapshot = snapshotId(fixture);
				return {
					fixture,
					labels,
					verdictFor: (c) => {
						const rec = cache.get(snapshot, claimKey(c));
						return rec &&
							rec.status !== "unresolved" &&
							isCurrentVerdict(rec, possibleFirstModels(fixture.provider))
							? rec.verdict
							: undefined;
					},
				};
			}),
		).text,
	);
}

async function writeTrace(
	path: string,
	fixture: ReplayFixture,
	report: LiveReport,
): Promise<void> {
	const traces = new Map(report.rounds.map((r) => [r.index, r.trace]));
	const rounds = fixture.rounds.map((r) => {
		const t = traces.get(r.index);
		if (!t) return r;
		const { trace: _old, ...rest } = r;
		return {
			...rest,
			trace: { candidates: t.candidates, posted: t.posted, usage: t.usage },
		};
	});
	const tmp = `${path}.tmp`;
	try {
		await writeFile(
			tmp,
			`${JSON.stringify({ ...fixture, rounds }, null, 2)}\n`,
		);
		await chmod(tmp, (await stat(path)).mode & 0o7777);
		await rename(tmp, path);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
}

function isSavedRun(json: unknown): boolean {
	return (
		typeof json === "object" &&
		json !== null &&
		"complete" in json &&
		"checkoutUnavailable" in json
	);
}

async function liveAll(
	dir: string,
	p: ParsedArgs,
	client: GhClient,
	out: (s: string) => void,
	strategy: ReviewStrategy,
	wire?: typeof defaultLiveWiring,
): Promise<number> {
	const buildLiveWiring = wire ?? defaultLiveWiring;
	const files = existsSync(dir)
		? (await readdir(dir)).filter((n) => FIXTURE_FILE.test(n)).sort()
		: [];
	if (files.length === 0) {
		out(`no fixtures found in ${dir}; record some with --record`);
		return 1;
	}
	if (p.saveRun) {
		const problem = await saveRunProblem(p.saveRun);
		if (problem) {
			out(problem);
			return 2;
		}
	}
	const cap = p.maxCost ?? 5;
	let remaining = cap;
	let failed = false;
	const models = new Set<string>();
	const saved: GateRun = {
		strategy: strategy.name,
		complete: false,
		stopped: "in progress",
		meta: { strategy: strategy.name, model: [], as: p.as ?? null },
		checkoutUnavailable: [],
		rounds: [],
	};
	const agentRuns: AgentRunEvent[] = [];
	const keep = (
		id: string,
		kept: LiveReport["rounds"],
		unavailable: number[] = [],
	) => {
		for (const r of kept) {
			if (r.model) models.add(r.model);
			saved.rounds.push({
				fixtureId: id,
				round: r.index,
				findings: r.findings,
				toolsAborted: r.toolsAborted,
				...(r.model ? { model: r.model } : {}),
			});
			agentRuns.push(...r.agentRuns);
		}
		for (const round of unavailable)
			saved.checkoutUnavailable.push({ fixtureId: id, round });
	};
	let partialPath: string | undefined;
	const problems: string[] = [];
	const persist = async (complete: boolean, stopped?: string) => {
		if (!p.saveRun) return;
		saved.complete = complete;
		saved.stopped = stopped;
		saved.meta.model = [...models].sort();
		const written = await saveGateRun(p.saveRun, saved);
		partialPath = written === p.saveRun ? undefined : written;
		if (complete && !partialPath)
			await rm(`${p.saveRun}.partial`, { force: true });
	};
	const finish = (code: number, spentUsd: number, estimated: boolean) => {
		if (partialPath)
			out(
				`incomplete run written to ${partialPath}; ${p.saveRun} keeps the earlier complete run`,
			);
		if (agentRuns.length > 0)
			out(formatAgentRunTable({ [strategy.name]: agentRuns }));
		out(
			`spent $${spentUsd.toFixed(2)} of cap $${cap.toFixed(2)}${estimated ? " (estimated)" : ""}`,
		);
		if (spentUsd <= cap) return code;
		out("WARNING: spend exceeded the cap");
		return 1;
	};
	const estimatedSpend = strategy.actualCostUsd === undefined;
	for (const name of files) {
		const f = JSON.parse(
			await readFile(join(dir, name), "utf8"),
		) as ReplayFixture;
		if (isSavedRun(f)) continue;
		if (p.reviewer !== undefined && fixtureReviewer(f) !== p.reviewer) continue;
		const id = fixtureId(f);
		const labelsPath = join(dir, `${id}.labels.json`);
		if (!existsSync(labelsPath)) {
			out(`${id}: missing ${id}.labels.json (run --record first)`);
			problems.push(`${id} skipped: no labels file`);
			if (f.expect?.clean) {
				out(`FAIL ${id}: clean fixture has no labels file`);
				failed = true;
			}
			continue;
		}
		const labels = JSON.parse(await readFile(labelsPath, "utf8")) as LabelFile;
		const wiring = buildLiveWiring(f, client);
		const rounds = f.rounds.slice(-(p.rounds ?? 2)).map((r) => r.index);
		out(
			p.as === undefined
				? `live ${id}`
				: `live ${id} as ${p.as} (fixture reviewer ${fixtureReviewer(f)})`,
		);
		let report: LiveReport;
		try {
			report = await runLiveTier({
				fixture: f,
				labels,
				rounds,
				maxCostUsd: remaining,
				asReviewer: p.as,
				out,
				strategy,
				...wiring,
			});
		} catch (error) {
			if (error instanceof LiveRunError) {
				const spent = cap - remaining + error.partial.spentUsd;
				out(
					`live failed for ${id}: ${error.message} (estimated spend $${spent.toFixed(2)} across fixtures, counting the failed round at its estimate; the real spend can be higher)`,
				);
				keep(id, error.partial.rounds, error.partial.checkoutUnavailable);
				await persist(false, `live failed for ${id}: ${error.message}`);
				return finish(1, spent, true);
			}
			if (!(error instanceof InvalidEstimateError)) {
				await persist(
					false,
					`live failed for ${id}: ${error instanceof Error ? error.message : String(error)}`,
				);
				finish(1, cap - remaining, estimatedSpend);
				throw error;
			}
			out(`live failed for ${id}: ${error.message}`);
			keep(id, []);
			await persist(false, `live failed for ${id}: ${error.message}`);
			return finish(1, cap - remaining, estimatedSpend);
		}
		remaining -= report.spentUsd;
		keep(id, report.rounds, report.checkoutUnavailable);
		await persist(false, "in progress");
		if (p.saveTrace) await writeTrace(join(dir, name), f, report);
		if (f.expect?.clean) {
			for (const r of report.rounds)
				if (r.posted > 0) {
					out(
						`FAIL ${id} round ${r.index}: clean fixture would post ${r.posted} findings`,
					);
					failed = true;
					problems.push(
						`${id} round ${r.index}: clean fixture would post findings`,
					);
				}
			const ran = new Set(report.rounds.map((r) => r.index));
			const skipped = rounds.find((i) => !ran.has(i));
			if (skipped !== undefined) {
				const noCheckout = report.checkoutUnavailable.includes(skipped);
				const why = noCheckout
					? "checkout unavailable for"
					: "cost cap stopped before";
				out(
					`UNCHECKED ${id}: ${why} round ${skipped} (${report.rounds.length} of ${rounds.length} rounds replayed)`,
				);
				if (noCheckout) {
					failed = true;
					problems.push(
						`${id} round ${skipped}: checkout unavailable, clean fixture unchecked`,
					);
				}
			}
		}
		if (report.stopped) {
			const reason =
				report.stopped === "unpriced"
					? "a round could not be priced"
					: `the cost cap was reached at ${id}`;
			out(
				`STOPPED: ${reason}; the run is incomplete and must be re-run before scoring`,
			);
			await persist(false, reason);
			return finish(
				1,
				cap - remaining,
				report.stopped === "unpriced" || estimatedSpend,
			);
		}
	}
	const unavailable = saved.checkoutUnavailable.map(
		(u) => `${u.fixtureId}#${u.round}`,
	);
	if (unavailable.length > 0)
		problems.push(
			`checkout unavailable for ${unavailable.length} round(s): ${unavailable.join(", ")}`,
		);
	await persist(
		problems.length === 0,
		problems.length === 0 ? undefined : problems.join("; "),
	);
	return finish(failed ? 1 : 0, cap - remaining, estimatedSpend);
}

async function runSeeds(
	p: ParsedArgs,
	deps: ReplayDeps,
	out: (s: string) => void,
): Promise<number> {
	const misuse =
		((p.live ||
			p.record !== undefined ||
			p.adjudicate !== undefined ||
			p.adjudicateResults ||
			p.investigateJoin !== undefined ||
			p.saveTrace ||
			p.allowCheckout ||
			p.saveRun !== undefined ||
			p.heldOut ||
			p.expectClean ||
			p.reviewer !== undefined ||
			p.as !== undefined ||
			p.bot !== undefined ||
			p.rounds !== undefined ||
			p.audit ||
			p.fixtures !== undefined ||
			p.maxAnthropic !== undefined ||
			p.maxOpenai !== undefined) &&
			"--seeds takes only --check, --plan, --strategy and --max-cost (no --fixtures)") ||
		(p.check &&
			(p.plan || p.strategy !== undefined || p.maxCost !== undefined) &&
			"--check takes no other seed flags") ||
		(p.maxCost !== undefined &&
			p.strategy === undefined &&
			"--max-cost requires --strategy") ||
		(p.gatePlan !== undefined &&
			!PLAN_HASH.test(p.gatePlan) &&
			"--gate-plan must be a 16 lowercase hex character plan hash") ||
		(p.gatePlan !== undefined &&
			(p.strategy === undefined || p.plan) &&
			"--gate-plan requires --strategy and does not apply to --plan") ||
		(p.maxCost !== undefined &&
			p.plan &&
			"--max-cost does not apply to --plan");
	if (misuse) {
		out(`${misuse}\n${USAGE}`);
		return 2;
	}
	const opts = { root: deps.seedsRoot, out };
	if (p.strategy === undefined && !p.plan) return checkSeeds(opts);
	registerBuiltinStrategies();
	let strategy: ReviewStrategy;
	try {
		strategy = getStrategy(p.strategy ?? "a");
	} catch (error) {
		if (!(error instanceof UnknownStrategyError)) throw error;
		out(error.message);
		return 2;
	}
	if (p.plan) return planSeeds(strategy, opts);
	const { gatePlan } = p;
	const gateRoot = deps.experimentsDir ?? defaultExperimentsDir();
	const gateFile = join(gateRoot, gatePlan ?? "", "seed-gates.json");
	let gateError: string | null = null;
	const code = await runSeedsWithStrategy(strategy, {
		...opts,
		maxCostUsd: p.maxCost ?? 5,
		onGate:
			gatePlan === undefined
				? undefined
				: (gate) => {
						try {
							writeSeedGate(gateRoot, gatePlan, strategy.name, gate);
							out(`gate written to ${gateFile}`);
						} catch (error) {
							gateError =
								error instanceof Error ? error.message : String(error);
						}
					},
	});
	if (gateError !== null) {
		out(`could not write ${gateFile}: ${gateError}`);
		return 1;
	}
	return code;
}

function checkExperimentFlags(p: ParsedArgs): string | null {
	if (p.experiment === undefined) {
		if (p.final) return "--final requires --experiment";
		return p.planFile !== undefined && !p.adjudicateResults
			? "--plan-file requires --experiment or --adjudicate-results"
			: null;
	}
	const others = [
		p.live,
		p.record,
		p.strategy,
		p.gatePlan,
		p.investigateJoin,
		p.adjudicate,
		p.adjudicateResults,
		p.seeds,
		p.check,
		p.plan,
		p.audit,
		p.rounds,
		p.maxCost,
		p.saveTrace,
		p.allowCheckout,
		p.saveRun,
		p.heldOut,
		p.expectClean,
		p.maxAnthropic,
		p.maxOpenai,
		p.reviewer,
		p.as,
		p.bot,
	];
	if (others.some((v) => v !== undefined && v !== false))
		return "--experiment takes only --plan-file, --final (score) and --fixtures";
	if (p.final && p.experiment !== "score")
		return "--final applies only to --experiment score";
	return null;
}

function checkAdjudicateResultsFlags(p: ParsedArgs): string | null {
	const others = [
		p.live,
		p.record,
		p.strategy,
		p.gatePlan,
		p.investigateJoin,
		p.adjudicate,
		p.seeds,
		p.check,
		p.audit,
		p.final,
		p.rounds,
		p.maxCost,
		p.saveTrace,
		p.allowCheckout,
		p.saveRun,
		p.heldOut,
		p.expectClean,
		p.reviewer,
		p.as,
		p.bot,
	];
	return others.some((v) => v !== undefined && v !== false)
		? "--adjudicate-results takes only --plan-file, --plan, --max-anthropic, --max-openai and --fixtures"
		: null;
}

export async function runReplay(
	args: string[],
	deps: ReplayDeps = {},
): Promise<number> {
	const out =
		deps.out ??
		((s: string) => {
			console.log(s);
		});
	const parsed = parseArgs(args);
	if (!parsed) {
		out(USAGE);
		return 2;
	}
	if (parsed.gate !== undefined) {
		const { gate, fixtures, ...others } = parsed;
		const paths = gate.split(",");
		if (
			paths.length !== 2 ||
			paths.some((x) => x === "") ||
			Object.values(others).some((v) => v !== undefined && v !== false)
		) {
			out(
				`--gate takes <baseline-run.json>,<tool-loop-run.json> and no other mode flags\n${USAGE}`,
			);
			return 2;
		}
		return runGate(paths[0] as string, paths[1] as string, {
			fixturesDir:
				fixtures ?? deps.fixturesDir ?? defaultFixturesDir(import.meta.url),
			listHeadTree: deps.listHeadTree ?? listHeadTree,
			out,
		});
	}
	const experimentMisuse = checkExperimentFlags(parsed);
	if (experimentMisuse) {
		out(`${experimentMisuse}\n${USAGE}`);
		return 2;
	}
	if (parsed.experiment) {
		const fixturesDir =
			parsed.fixtures ??
			deps.fixturesDir ??
			defaultFixturesDir(import.meta.url);
		return runExperiment(
			{
				mode: parsed.experiment,
				planFile: parsed.planFile ?? defaultPlanFile(import.meta.url),
				final: parsed.final === true,
			},
			deps.experiment ??
				realExperimentDeps({
					fixturesDir,
					out,
					client: deps.client,
					adjudicationDir: deps.adjudicationDir,
				}),
		);
	}
	if (parsed.adjudicateResults) {
		const misuse = checkAdjudicateResultsFlags(parsed);
		if (misuse) {
			out(`${misuse}\n${USAGE}`);
			return 2;
		}
		registerBuiltinStrategies();
		return runResultsAdjudication({
			planFile: parsed.planFile ?? defaultPlanFile(import.meta.url),
			root: deps.experimentsDir ?? defaultExperimentsDir(),
			fixturesDir:
				parsed.fixtures ??
				deps.fixturesDir ??
				defaultFixturesDir(import.meta.url),
			caps: {
				anthropic: parsed.maxAnthropic ?? DEFAULT_MAX_ANTHROPIC,
				openai: parsed.maxOpenai ?? DEFAULT_MAX_OPENAI,
			},
			plan: parsed.plan === true,
			client: deps.client ?? ghCli(),
			out,
			registry: deps.experiment?.registry ?? getStrategy,
			cacheDir: deps.adjudicationDir,
			judges:
				deps.adjudicationJudges ??
				(async () =>
					(await import("./adjudication/model-judges.js"))
						.modelAdjudicationJudges),
		});
	}
	if (parsed.seeds) return runSeeds(parsed, deps, out);
	const misuse =
		(parsed.check && "--check requires --seeds") ||
		(parsed.gatePlan !== undefined &&
			"--gate-plan requires --seeds --strategy") ||
		((parsed.allowCheckout || parsed.saveRun !== undefined) &&
			(!parsed.live || parsed.record !== undefined) &&
			"--allow-checkout and --save-run require --live without --record") ||
		(parsed.saveTrace &&
			(!parsed.live || parsed.record !== undefined) &&
			"--save-trace requires --live without --record") ||
		((parsed.heldOut || parsed.expectClean) &&
			parsed.record === undefined &&
			"--held-out and --expect-clean require --record") ||
		(parsed.as !== undefined &&
			(!parsed.live ||
				parsed.saveTrace ||
				parsed.record !== undefined ||
				parsed.investigateJoin !== undefined ||
				parsed.adjudicate !== undefined) &&
			"--as requires --live and cannot combine with --save-trace, --record, --investigate-join or --adjudicate") ||
		(parsed.strategy !== undefined &&
			(!parsed.live || parsed.record !== undefined) &&
			"--strategy requires --live without --record") ||
		(parsed.investigateJoin !== undefined &&
			(parsed.live ||
				parsed.reviewer !== undefined ||
				parsed.bot !== undefined ||
				parsed.record !== undefined ||
				parsed.saveTrace ||
				parsed.strategy !== undefined ||
				parsed.rounds !== undefined ||
				parsed.maxCost !== undefined ||
				parsed.heldOut ||
				parsed.expectClean ||
				!FIXTURE_ID.test(parsed.investigateJoin)) &&
			"--investigate-join takes a fixture id and no other mode flags") ||
		(parsed.adjudicate !== undefined &&
			(parsed.live ||
				parsed.reviewer !== undefined ||
				parsed.bot !== undefined ||
				parsed.record !== undefined ||
				parsed.investigateJoin !== undefined ||
				parsed.saveTrace ||
				parsed.strategy !== undefined ||
				parsed.rounds !== undefined ||
				parsed.maxCost !== undefined ||
				parsed.heldOut ||
				parsed.expectClean ||
				(parsed.plan && parsed.audit) ||
				!FIXTURE_ID.test(parsed.adjudicate)) &&
			"--adjudicate takes a fixture id, optional caps, and either --plan or --audit, with no other mode flags") ||
		(parsed.adjudicate === undefined &&
			(parsed.plan ||
				parsed.audit ||
				parsed.maxAnthropic !== undefined ||
				parsed.maxOpenai !== undefined) &&
			"--plan, --audit, --max-anthropic and --max-openai require --adjudicate");
	if (misuse) {
		out(`${misuse}\n${USAGE}`);
		return 2;
	}
	if (parsed.as !== undefined) {
		const known = listReviewerIds();
		if (!known.includes(parsed.as)) {
			out(
				`unknown reviewer "${parsed.as}" for --as; known: ${known.join(", ")}`,
			);
			return 2;
		}
		const missing = missingProviderKeys(parsed.as, "cli");
		if (missing.length > 0) {
			out(`--as ${parsed.as} needs ${missing.join(", ")} in the environment`);
			return 1;
		}
	}
	let strategy: ReviewStrategy | undefined;
	if (parsed.live) {
		registerBuiltinStrategies();
		try {
			strategy = getStrategy(parsed.strategy ?? "a");
		} catch (error) {
			if (!(error instanceof UnknownStrategyError)) throw error;
			out(error.message);
			return 2;
		}
		if (strategy.needsCheckout && !parsed.allowCheckout) {
			out(
				`strategy ${strategy.name} clones the PR repository from GitHub into ~/.ai-review/checkouts; pass --allow-checkout to permit it\n${USAGE}`,
			);
			return 2;
		}
	}
	const dir =
		parsed.fixtures ?? deps.fixturesDir ?? defaultFixturesDir(import.meta.url);
	if (parsed.adjudicate !== undefined)
		return runAdjudication({
			id: parsed.adjudicate,
			dir,
			caps: {
				anthropic: parsed.maxAnthropic ?? DEFAULT_MAX_ANTHROPIC,
				openai: parsed.maxOpenai ?? DEFAULT_MAX_OPENAI,
			},
			plan: parsed.plan === true,
			audit: parsed.audit === true,
			client: deps.client ?? ghCli(),
			out,
			cacheDir: deps.adjudicationDir,
			judges:
				deps.adjudicationJudges ??
				(async () =>
					(await import("./adjudication/model-judges.js"))
						.modelAdjudicationJudges),
		});
	if (parsed.investigateJoin !== undefined)
		return investigate(
			parsed,
			dir,
			deps.client ?? ghCli(),
			out,
			deps.joinJudge ?? realJoinJudge,
		);
	if (parsed.record !== undefined)
		return record(parsed, dir, deps.client ?? ghCli(), out);
	if (strategy)
		return liveAll(
			dir,
			parsed,
			deps.client ?? ghCli(),
			out,
			strategy,
			deps.liveWiring,
		);
	return replayAll(
		dir,
		deps.pipeline ?? todaysCodePipeline,
		out,
		deps.adjudicationDir,
	);
}
