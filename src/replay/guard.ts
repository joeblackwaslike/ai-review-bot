import { fixtureId } from "./claims.js";
import { earlierRepeats } from "./metrics.js";
import type { ReplayResult } from "./replay.js";
import type { LabelFile, ReplayFixture } from "./types.js";

export interface GuardReport {
	failures: string[];
	warnings: string[];
	unexpectedSuppression: string[];
}

export function checkRecall(
	f: ReplayFixture,
	labels: LabelFile,
	result: ReplayResult,
): GuardReport {
	const report: GuardReport = {
		failures: [],
		warnings: [],
		unexpectedSuppression: [],
	};
	const suppressed = new Set(result.rounds.flatMap((r) => r.suppressed));
	const held = new Set(result.rounds.flatMap((r) => r.held ?? []));
	const matchedTo = new Map(
		result.rounds.flatMap((r) => Object.entries(r.matchedTo ?? {})),
	);
	const labelOf = new Map(labels.labels.map((l) => [l.claimId, l]));
	const allowed = new Set(labels.allowedSuppression);
	const isConfirmedRepeat = (id: string) =>
		earlierRepeats(f, labels, id, true).length > 0;

	for (const id of suppressed) {
		const label = labelOf.get(id);
		if (label?.confirmed && label.label === "fixed" && !isConfirmedRepeat(id)) {
			report.failures.push(
				`confirmed fixed first-round claim ${id} was suppressed`,
			);
		}
		if (allowed.has(id)) {
			if (!isConfirmedRepeat(id)) {
				report.failures.push(`${id} is allowed but not a repeat`);
			}
			continue;
		}
		report.unexpectedSuppression.push(id);
		if (label?.label === "fixed" && label.confirmed && !isConfirmedRepeat(id)) {
			continue;
		}
		const message = `unexpected suppression of ${id}`;
		if (label?.confirmed) report.failures.push(message);
		else report.warnings.push(message);
	}

	for (const id of held) {
		if (!isConfirmedRepeat(id))
			report.warnings.push(`held ${id} is not a confirmed repeat`);
	}

	const lost = (id: string) => suppressed.has(id) || held.has(id);
	for (const pair of labels.negativePairs) {
		const directions: [string, string][] = [
			[pair.a, pair.b],
			[pair.b, pair.a],
		];
		for (const [id, other] of directions) {
			const by = matchedTo.get(id);
			if (lost(id) && (by === undefined || by === other)) {
				report.failures.push(
					`negative pair (${pair.a}, ${pair.b}) lost ${id}: similar claims describing different defects must both survive`,
				);
			}
		}
	}
	return report;
}

/** Checks clean-PR fixtures: any round whose trace posted something is a violation. */
export function checkClean(fixtures: ReplayFixture[]): {
	violations: string[];
	unchecked: string[];
} {
	const violations: string[] = [];
	const unchecked: string[] = [];
	for (const f of fixtures) {
		if (!f.expect?.clean) continue;
		const id = fixtureId(f);
		if (f.rounds.some((r) => !r.trace)) unchecked.push(id);
		for (const r of f.rounds) {
			if (r.trace && r.trace.posted.length > 0)
				violations.push(`${id} round ${r.index}`);
		}
	}
	return { violations, unchecked };
}
