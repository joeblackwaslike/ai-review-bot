import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { isSameClaim } from "../claim-dedupe.js";
import type { LiveFinding } from "./live.js";
import type { LabelFile, PostedClaim, ReplayFixture } from "./types.js";

export interface GateRound {
	fixtureId: string;
	round: number;
	findings: LiveFinding[];
	/** True when the round signal had fired by the end of that round, so tool calls may have been cut off. */
	toolsAborted?: boolean;
}

/** What one `replay --live --save-run` wrote: the raw findings of one arm. */
export interface GateRun {
	strategy: string;
	rounds: GateRound[];
}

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
	run: GateRun,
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
export function pairRuns(a: GateRun, b: GateRun): [GateRun, GateRun] {
	const key = (r: GateRound) => `${r.fixtureId}#${r.round}`;
	const inA = new Set(a.rounds.map(key));
	const inB = new Set(b.rounds.map(key));
	return [
		{ ...a, rounds: a.rounds.filter((r) => inB.has(key(r))) },
		{ ...b, rounds: b.rounds.filter((r) => inA.has(key(r))) },
	];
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
		const fixture = JSON.parse(
			await readFile(join(deps.fixturesDir, `${id}.json`), "utf8"),
		) as ReplayFixture;
		const labels = JSON.parse(
			await readFile(join(deps.fixturesDir, `${id}.labels.json`), "utf8"),
		) as LabelFile;
		const claims = fixture.rounds.flatMap((r) => r.claims);
		const labelOf = new Map(labels.labels.map((l) => [l.claimId, l.label]));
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

/**
 * Reads two saved runs (a baseline run of strategy `a` and a `tool-loop` run), checks they
 * are the expected strategies over the same fixtures, pairs them, scores both against the
 * fixtures' labels and prints the verdict. Returns 0 on pass, 1 on fail and 2 when the
 * inputs are not a valid pair.
 */
export async function runGate(
	baselinePath: string,
	toolLoopPath: string,
	deps: GateDeps,
): Promise<number> {
	const read = async (path: string) =>
		JSON.parse(await readFile(path, "utf8")) as GateRun;
	const rawBaseline = await read(baselinePath);
	const rawToolLoop = await read(toolLoopPath);
	if (rawBaseline.strategy !== "a" || rawToolLoop.strategy !== "tool-loop") {
		deps.out(
			`gate INVALID: expected a baseline run of strategy "a" and a tool loop run of strategy "tool-loop", got "${rawBaseline.strategy}" and "${rawToolLoop.strategy}"`,
		);
		return 2;
	}
	const inBaseline = fixtureSet(rawBaseline);
	const inToolLoop = fixtureSet(rawToolLoop);
	const onlyOne = [...inBaseline, ...inToolLoop].filter(
		(id) => inBaseline.has(id) !== inToolLoop.has(id),
	);
	if (onlyOne.length > 0) {
		deps.out(
			`gate INVALID: the runs cover different fixtures; only one arm has ${[...new Set(onlyOne)].join(", ")}`,
		);
		return 2;
	}
	const [baseline, toolLoop] = pairRuns(rawBaseline, rawToolLoop);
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
}
