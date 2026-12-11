import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
	access,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { isSameClaim } from "../claim-dedupe.js";
import type { LiveFinding } from "./live.js";
import type { PostedClaim } from "./types.js";

export const MIN_PAIRED_ROUNDS = 10;

const SAFE_NAME = /^(?!\.+$)[\w.-]+$/;

const findingSchema = z.object({
	title: z.string(),
	path: z.string().nullable(),
	line: z.number().nullable(),
	body: z.string().optional(),
	severity: z.string().optional(),
	suppressible: z.boolean().optional(),
});

const roundSchema = z.object({
	fixtureId: z.string().regex(SAFE_NAME),
	round: z.number().int().nonnegative(),
	model: z.string().optional(),
	findings: z.array(findingSchema),
	/** True when the round signal had fired by the end of that round, so tool calls may have been cut off. */
	toolsAborted: z.boolean().optional(),
});

const gateRunSchema = z.object({
	strategy: z.string(),
	/** True only when the whole run finished: no cap or unpriced stop, no failure, no skipped round. */
	complete: z.boolean(),
	stopped: z.string().optional(),
	meta: z.object({
		strategy: z.string(),
		model: z.array(z.string()),
		as: z.string().nullable(),
	}),
	checkoutUnavailable: z.array(
		z.object({ fixtureId: z.string(), round: z.number().int() }),
	),
	rounds: z.array(roundSchema),
});

const gateFixtureSchema = z.object({
	owner: z.string(),
	repo: z.string(),
	rounds: z.array(
		z.object({
			index: z.number().int(),
			headSha: z.string(),
			claims: z.array(
				z.custom<PostedClaim>(
					(v) =>
						typeof v === "object" &&
						v !== null &&
						typeof (v as { id?: unknown }).id === "string",
				),
			),
		}),
	),
});

const gateLabelsSchema = z.object({
	labels: z.array(z.object({ claimId: z.string(), label: z.string() })),
});

export type GateRound = z.infer<typeof roundSchema>;

/** What one `replay --live --save-run` wrote: the raw findings of one arm and whether the run finished. */
export type GateRun = z.infer<typeof gateRunSchema>;

export interface GateContext {
	claims: PostedClaim[];
	labelOf: Map<string, string>;
	headTree: ReadonlySet<string>;
}

export interface GateScore {
	findings: number;
	fixed: number;
	rejected: number;
	newUnlabeled: number;
	duplicates: number;
	crossFile: number;
	newUnlabeledXf: number;
	fixedXf: number;
	rejectedXf: number;
	toolsAbortedRounds: number;
	rounds: number;
}

export interface GateVerdict {
	pass: boolean;
	reasons: string[];
	baselineRejectedShare: number | null;
	toolLoopRejectedShare: number | null;
}

const PATH_TOKEN = /[A-Za-z0-9_@.~+-]+(?:\/[A-Za-z0-9_@.~+-]+)*/g;
const TRAILING_PUNCTUATION = /[.,;:)\]]+$/;

function namedPaths(text: string): string[] {
	return (text.match(PATH_TOKEN) ?? []).map((token) =>
		token.replace(/^\.\//, "").replace(TRAILING_PUNCTUATION, ""),
	);
}

/**
 * A finding is cross-file when its title or body names a path that exists in the head
 * tree and differs from the path it is anchored to. Only full repository paths count, so
 * a bare base name of a nested file does not. Deterministic: no model is involved.
 */
export function isCrossFile(
	finding: LiveFinding,
	headTree: ReadonlySet<string>,
): boolean {
	return namedPaths(`${finding.title}\n${finding.body ?? ""}`).some(
		(path) => path !== finding.path && headTree.has(path),
	);
}

/**
 * The first labeled claim the finding restates (`isSameClaim`), searching every labeled
 * claim of the fixture in claim order, and its label. A finding that matches two claims is
 * credited to the first only. `label` is `undefined` unless the first match is `fixed` or
 * `rejected`.
 */
export function labelFinding(
	finding: LiveFinding,
	claims: PostedClaim[],
	labelOf: Map<string, string>,
): { claimId: string; label: "fixed" | "rejected" } | undefined {
	const hit = claims.find((c) => labelOf.has(c.id) && isSameClaim(finding, c));
	const label = hit ? labelOf.get(hit.id) : undefined;
	return hit && (label === "fixed" || label === "rejected")
		? { claimId: hit.id, label }
		: undefined;
}

/**
 * Counts one arm's labeled outcomes, overall and for cross-file findings. Each labeled
 * claim is credited once per arm: a later finding that restates an already credited claim
 * (a duplicate in the round, or the same claim restated in another round) counts as a
 * duplicate and adds to no outcome.
 */
export function scoreRun(
	run: { rounds: GateRound[] },
	contextFor: (fixtureId: string, round: number) => GateContext | undefined,
): GateScore {
	const score: GateScore = {
		findings: 0,
		fixed: 0,
		rejected: 0,
		newUnlabeled: 0,
		duplicates: 0,
		crossFile: 0,
		newUnlabeledXf: 0,
		fixedXf: 0,
		rejectedXf: 0,
		toolsAbortedRounds: 0,
		rounds: 0,
	};
	const credited = new Set<string>();
	for (const r of run.rounds) {
		const ctx = contextFor(r.fixtureId, r.round);
		if (!ctx) continue;
		score.rounds++;
		if (r.toolsAborted) score.toolsAbortedRounds++;
		for (const f of r.findings) {
			score.findings++;
			const xf = isCrossFile(f, ctx.headTree);
			if (xf) score.crossFile++;
			const hit = labelFinding(f, ctx.claims, ctx.labelOf);
			if (!hit) {
				score.newUnlabeled++;
				if (xf) score.newUnlabeledXf++;
				continue;
			}
			const key = `${r.fixtureId}#${hit.claimId}`;
			if (credited.has(key)) {
				score.duplicates++;
				continue;
			}
			credited.add(key);
			score[hit.label]++;
			if (!xf) continue;
			if (hit.label === "fixed") score.fixedXf++;
			else score.rejectedXf++;
		}
	}
	return score;
}

const share = (s: GateScore): number | null => {
	const total = s.fixedXf + s.rejectedXf;
	return total === 0 ? null : s.rejectedXf / total;
};

/**
 * The pass rule of the gate: strictly more cross-file findings fixed in total, a rejected
 * share no higher than the baseline's, and fail when either arm has no labeled
 * cross-file finding.
 */
export function gateVerdict(
	baseline: GateScore,
	toolLoop: GateScore,
): GateVerdict {
	const baselineRejectedShare = share(baseline);
	const toolLoopRejectedShare = share(toolLoop);
	const reasons: string[] = [];
	if (baselineRejectedShare === null || toolLoopRejectedShare === null) {
		reasons.push(
			`no evidence: labeled cross-file findings baseline ${baseline.fixedXf + baseline.rejectedXf}, tool loop ${toolLoop.fixedXf + toolLoop.rejectedXf}`,
		);
		return {
			pass: false,
			reasons,
			baselineRejectedShare,
			toolLoopRejectedShare,
		};
	}
	if (toolLoop.fixedXf <= baseline.fixedXf)
		reasons.push(
			`cross-file fixed ${toolLoop.fixedXf} is not above baseline ${baseline.fixedXf}`,
		);
	if (toolLoopRejectedShare > baselineRejectedShare)
		reasons.push(
			`rejected share ${toolLoopRejectedShare.toFixed(3)} is above baseline ${baselineRejectedShare.toFixed(3)}`,
		);
	return {
		pass: reasons.length === 0,
		reasons,
		baselineRejectedShare,
		toolLoopRejectedShare,
	};
}

/** Keeps only the rounds both arms completed. */
export function pairRuns<T extends { rounds: GateRound[] }>(
	a: T,
	b: T,
): [T, T] {
	const key = (r: GateRound) => `${r.fixtureId}#${r.round}`;
	const inA = new Set(a.rounds.map(key));
	const inB = new Set(b.rounds.map(key));
	return [
		{ ...a, rounds: a.rounds.filter((r) => inB.has(key(r))) },
		{ ...b, rounds: b.rounds.filter((r) => inA.has(key(r))) },
	];
}

/**
 * Why a `--save-run` path cannot be written, or `undefined` when its directory exists and is
 * writable. Checked before the first paid call so a typo does not cost a whole run.
 */
export async function saveRunProblem(
	path: string,
): Promise<string | undefined> {
	const dir = dirname(path);
	try {
		if (!(await stat(dir)).isDirectory())
			return `--save-run directory ${dir} is not a directory`;
		await access(dir, constants.W_OK);
		return undefined;
	} catch (error) {
		return `--save-run directory ${dir} is not writable: ${error instanceof Error ? error.message : String(error)}`;
	}
}

async function holdsCompleteRun(path: string): Promise<boolean> {
	try {
		const saved = JSON.parse(await readFile(path, "utf8")) as {
			complete?: unknown;
		};
		return saved.complete === true;
	} catch {
		return false;
	}
}

/**
 * Writes a run through a uniquely named 0600 temp file and a rename. An incomplete run never
 * replaces a complete one: it goes to `<path>.partial` instead. Returns the path written.
 */
export async function saveGateRun(path: string, run: GateRun): Promise<string> {
	const target =
		!run.complete && (await holdsCompleteRun(path)) ? `${path}.partial` : path;
	const tmp = `${target}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmp, `${JSON.stringify(run, null, 2)}\n`, { mode: 0o600 });
		await rename(tmp, target);
	} catch (error) {
		await rm(tmp, { force: true });
		throw error;
	}
	return target;
}

export interface GateDeps {
	fixturesDir: string;
	listHeadTree: (
		owner: string,
		repo: string,
		headSha: string,
	) => Promise<string[]>;
	out: (line: string) => void;
}

class GateInputError extends Error {}

async function readJson<T>(
	path: string,
	schema: z.ZodType<T>,
	what: string,
): Promise<T> {
	let text: string;
	try {
		text = await readFile(path, "utf8");
	} catch (error) {
		throw new GateInputError(
			`cannot read ${what} ${path}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
	let json: unknown;
	try {
		json = JSON.parse(text);
	} catch {
		throw new GateInputError(`${what} ${path} is not valid JSON`);
	}
	const parsed = schema.safeParse(json);
	if (!parsed.success) {
		const issue = parsed.error.issues[0];
		throw new GateInputError(
			`${what} ${path} has the wrong shape: ${issue?.path.join(".") || "(root)"} ${issue?.message ?? ""}`.trim(),
		);
	}
	return parsed.data;
}

async function loadContexts(
	runs: GateRun[],
	deps: GateDeps,
): Promise<(fixtureId: string, round: number) => GateContext | undefined> {
	const wanted = new Set(
		runs.flatMap((r) => r.rounds.map((x) => `${x.fixtureId}#${x.round}`)),
	);
	const fixtureIds = new Set(
		runs.flatMap((r) => r.rounds.map((x) => x.fixtureId)),
	);
	const contexts = new Map<string, GateContext>();
	for (const id of fixtureIds) {
		const fixture = await readJson(
			join(deps.fixturesDir, `${id}.json`),
			gateFixtureSchema,
			"fixture",
		);
		const labels = await readJson(
			join(deps.fixturesDir, `${id}.labels.json`),
			gateLabelsSchema,
			"labels file",
		);
		const claims = fixture.rounds.flatMap((r) => r.claims);
		const labelOf = new Map(labels.labels.map((l) => [l.claimId, l.label]));
		const present = new Set(fixture.rounds.map((r) => r.index));
		for (const key of wanted) {
			const [fid, index] = key.split("#") as [string, string];
			if (fid === id && !present.has(Number(index)))
				throw new GateInputError(
					`fixture ${id} has no round ${index}, which a run file lists`,
				);
		}
		for (const round of fixture.rounds) {
			if (!wanted.has(`${id}#${round.index}`)) continue;
			const tree = await deps.listHeadTree(
				fixture.owner,
				fixture.repo,
				round.headSha,
			);
			contexts.set(`${id}#${round.index}`, {
				claims,
				labelOf,
				headTree: new Set(tree),
			});
		}
	}
	return (fixtureId, round) => contexts.get(`${fixtureId}#${round}`);
}

const line = (name: string, s: GateScore): string =>
	`${name}: ${s.rounds} rounds, ${s.findings} findings (${s.crossFile} cross-file), labeled ${s.fixed} fixed and ${s.rejected} rejected, ${s.newUnlabeled} new unlabeled (${s.newUnlabeledXf} cross-file), ${s.duplicates} repeat matches; cross-file fixed ${s.fixedXf}, rejected ${s.rejectedXf}; rounds with tools cut off by the round signal ${s.toolsAbortedRounds}`;

const fixtureSet = (run: GateRun): Set<string> =>
	new Set(run.rounds.map((r) => r.fixtureId));

function armProblem(baseline: GateRun, toolLoop: GateRun): string | undefined {
	for (const run of [baseline, toolLoop])
		if (!run.complete)
			return `${run.strategy} run is incomplete: ${run.stopped ?? "the run did not finish"}`;
	for (const run of [baseline, toolLoop]) {
		const seen = new Set<string>();
		for (const r of run.rounds) {
			const key = `${r.fixtureId}#${r.round}`;
			if (seen.has(key))
				return `${run.strategy} run lists ${key} more than once`;
			seen.add(key);
		}
	}
	const inBaseline = fixtureSet(baseline);
	const inToolLoop = fixtureSet(toolLoop);
	const onlyOne = [...inBaseline, ...inToolLoop].filter(
		(id) => inBaseline.has(id) !== inToolLoop.has(id),
	);
	if (onlyOne.length > 0)
		return `the runs cover different fixtures; only one arm has ${[...new Set(onlyOne)].join(", ")}`;
	if (baseline.meta.as !== toolLoop.meta.as)
		return `the arms ran as different reviewers (--as): baseline ${baseline.meta.as ?? "none"}, tool loop ${toolLoop.meta.as ?? "none"}`;
	return undefined;
}

function modelMismatch(a: GateRun, b: GateRun): string | undefined {
	const modelOf = new Map(
		b.rounds.map((r) => [`${r.fixtureId}#${r.round}`, r.model]),
	);
	for (const r of a.rounds) {
		const key = `${r.fixtureId}#${r.round}`;
		if (r.model === undefined || modelOf.get(key) === undefined)
			return `the model is unrecorded at ${key}, so the arms cannot be shown to match`;
		if (modelOf.get(key) !== r.model)
			return `the arms used different models at ${key}: baseline ${r.model ?? "unrecorded"}, tool loop ${modelOf.get(key) ?? "unrecorded"}`;
	}
	return undefined;
}

/**
 * Reads two saved runs (a baseline run of strategy `a` and a `tool-loop` run), checks they
 * are complete runs of the expected strategies over the same fixtures with the same
 * reviewer and models and at least `MIN_PAIRED_ROUNDS` paired rounds, scores both against
 * the fixtures' labels and prints the verdict. Returns 0 on pass, 1 on fail and 2 when the
 * inputs are not a valid pair or cannot be read.
 */
export async function runGate(
	baselinePath: string,
	toolLoopPath: string,
	deps: GateDeps,
): Promise<number> {
	const invalid = (cause: string) => {
		deps.out(`gate INVALID: ${cause}`);
		return 2;
	};
	try {
		const rawBaseline = await readJson(baselinePath, gateRunSchema, "run file");
		const rawToolLoop = await readJson(toolLoopPath, gateRunSchema, "run file");
		if (rawBaseline.strategy !== "a" || rawToolLoop.strategy !== "tool-loop")
			return invalid(
				`expected a baseline run of strategy "a" and a tool loop run of strategy "tool-loop", got "${rawBaseline.strategy}" and "${rawToolLoop.strategy}"`,
			);
		const problem = armProblem(rawBaseline, rawToolLoop);
		if (problem) return invalid(problem);
		const [baseline, toolLoop] = pairRuns(rawBaseline, rawToolLoop);
		const mismatch = modelMismatch(baseline, toolLoop);
		if (mismatch) return invalid(mismatch);
		if (baseline.rounds.length < MIN_PAIRED_ROUNDS)
			return invalid(
				`only ${baseline.rounds.length} paired rounds, at least ${MIN_PAIRED_ROUNDS} are needed`,
			);
		const dropped =
			rawBaseline.rounds.length -
			baseline.rounds.length +
			(rawToolLoop.rounds.length - toolLoop.rounds.length);
		const contextFor = await loadContexts([baseline, toolLoop], deps);
		const a = scoreRun(baseline, contextFor);
		const b = scoreRun(toolLoop, contextFor);
		const verdict = gateVerdict(a, b);
		deps.out(
			"note: replay uses lexical symbols only (no Serena), so a pass is not a result for the production tool set. `replay --live` labels findings by v1 repeat-pair matching; this gate uses v2 matching, so the numbers differ.",
		);
		deps.out(
			`gate: ${baseline.rounds.length} paired rounds over ${fixtureSet(baseline).size} fixtures (${dropped} unpaired rounds dropped)`,
		);
		deps.out(line(baseline.strategy, a));
		deps.out(line(toolLoop.strategy, b));
		if (b.toolsAbortedRounds > 0)
			deps.out(
				`WARNING: the tool arm lost tools in ${b.toolsAbortedRounds} rounds, so it partly ran diff-only`,
			);
		deps.out(verdict.pass ? "gate PASS" : "gate FAIL");
		for (const reason of verdict.reasons) deps.out(`  ${reason}`);
		return verdict.pass ? 0 : 1;
	} catch (error) {
		return invalid(error instanceof Error ? error.message : String(error));
	}
}
