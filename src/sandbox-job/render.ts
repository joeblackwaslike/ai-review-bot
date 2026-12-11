import { ADVISORY_SKILLS, lowered } from "../advisory.js";
import {
	COST_UNAVAILABLE,
	computeReadinessScore,
	type ReviewComment,
	type ReviewDecision,
	severityBadge,
} from "../review.js";
import type { ReviewerId } from "../reviewer-id.js";
import { legacyProviderOf } from "../reviewer-id.js";
import type { Finding } from "./protocol.js";
import { sanitizeText, unfenceUnclosed } from "./sanitize.js";

/** Facts the orchestrator holds itself. The sandbox supplies none of them. */
export interface TrustedInputs {
	commentPrefix: string;
	/** This review's ordinal on the PR: the prior count plus one. */
	reviewCount: number;
	headSha: string;
	reviewer: ReviewerId;
	model: string;
	cost: number | undefined;
	/** Fixed-text disclosure lines the host built from its own data, shown under the summary. */
	notices?: readonly string[];
	validLinesByPath: Map<string, Set<number>>;
}

const MAX_BODY_CHARS = 65_000;
const MAX_LABEL_CHARS = 200;
const NOTE_RESERVE = 400;

const isAdvisory = (finding: Finding): boolean =>
	finding.advisory === true || ADVISORY_SKILLS.has(finding.agent);

const severityOf = (finding: Finding): Finding["severity"] =>
	isAdvisory(finding)
		? (lowered(finding.severity) as Finding["severity"])
		: finding.severity;

const line = (finding: Finding): string =>
	`${severityBadge(severityOf(finding))}${isAdvisory(finding) ? " · advisory" : ""}\n\n${unfenceUnclosed(finding.text)}`;

const bullet = (finding: Finding): string =>
	`- ${line(finding).replaceAll("\n", "\n  ")}\n  (${sanitizeText(finding.agent)})`;

function generalBlock(general: Finding[], budget: number): string[] {
	const ordered = [
		...general.filter((f) => !isAdvisory(f)),
		...general.filter(isAdvisory),
	];
	const kept: Finding[] = [];
	let used = 0;
	for (const finding of ordered) {
		const size = bullet(finding).length + 1;
		if (used + size > budget) break;
		kept.push(finding);
		used += size;
	}
	const omitted = general.length - kept.length;
	const render = (items: Finding[]) => items.map(bullet).join("\n");
	const shown = kept.filter((f) => !isAdvisory(f));
	const shownAdvisory = kept.filter(isAdvisory);
	return [
		...(shown.length > 0 ? [render(shown)] : []),
		...(shownAdvisory.length > 0
			? [
					`#### Quality and architecture notes\n\nAdvisory only. These never block the PR.\n\n${render(shownAdvisory)}`,
				]
			: []),
		...(omitted > 0
			? [
					`- ${omitted} more finding${omitted === 1 ? "" : "s"} omitted to fit GitHub's size limit.`,
				]
			: []),
	];
}

/**
 * Renders validated sandbox findings as a COMMENT-only review. The event is
 * fixed: no finding, however severe or numerous, can make it APPROVE or
 * REQUEST_CHANGES, and no thread is resolved. A finding whose line is not in
 * `trusted.validLinesByPath` goes to the body instead of an inline comment.
 * Findings must already have passed `validateFindings`.
 */
export function renderSandboxDecision(
	findings: Finding[],
	trusted: TrustedInputs,
): ReviewDecision {
	const comments: ReviewComment[] = [];
	const general: Finding[] = [];
	for (const finding of findings) {
		const { path, line: lineNumber } = finding;
		if (
			path !== null &&
			lineNumber !== null &&
			trusted.validLinesByPath.get(path)?.has(lineNumber) === true
		) {
			comments.push({
				path,
				line: lineNumber,
				side: "RIGHT",
				body: line(finding),
			});
		} else {
			general.push(finding);
		}
	}
	const summary =
		findings.length === 0
			? "No findings."
			: `${findings.length} finding${findings.length === 1 ? "" : "s"}, ${comments.length} inline.`;
	const cost =
		trusted.cost === undefined
			? "cost unavailable"
			: `$${trusted.cost.toFixed(6)}`;
	const prefix = trusted.commentPrefix.slice(0, MAX_LABEL_CHARS);
	const model = trusted.model.slice(0, MAX_LABEL_CHARS);
	const readiness = computeReadinessScore({
		event: "COMMENT",
		hasP0: findings.some((f) => !isAdvisory(f) && f.severity === "P0"),
		survivingPrior: [],
		partial: true,
	});
	const markers = [
		`<!-- ai-review:sha=${trusted.headSha} -->`,
		`<!-- ai-review:review=${trusted.reviewCount} -->`,
		`<!-- ai-review:readiness=${readiness} -->`,
		`<!-- ai-review:reviewer=${trusted.reviewer} -->`,
		`<!-- ai-review:provider=${legacyProviderOf(trusted.reviewer)} -->`,
		`<!-- ai-review:model=${model} -->`,
		`<!-- ai-review:findings=${general.length} -->`,
		`<!-- ai-review:cost=${trusted.cost === undefined ? COST_UNAVAILABLE : trusted.cost.toFixed(6)} -->`,
	].join("\n");
	const footer = `---\n*Model: ${model} · ${cost} · [ai-review-bot](https://github.com/joeblackwaslike/ai-review-bot)*`;
	const head = [`### ${prefix}`, summary, ...(trusted.notices ?? [])];
	const fixed = [...head, markers, footer].join("\n\n").length;
	const body = [
		...head,
		...generalBlock(general, MAX_BODY_CHARS - fixed - NOTE_RESERVE),
		markers,
		footer,
	].join("\n\n");
	return {
		event: "COMMENT",
		body,
		summary,
		comments,
		metadata: {
			model,
			tier1Count: 0,
			tier2Skills: [],
			generalFindings: general.length,
			inlineComments: comments.length,
			cost: trusted.cost,
		},
		validLinesByPath: trusted.validLinesByPath,
	};
}
