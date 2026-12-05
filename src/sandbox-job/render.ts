import {
	type ReviewComment,
	type ReviewDecision,
	severityBadge,
} from "../review.js";
import type { ReviewerId } from "../reviewer-id.js";
import type { Finding } from "./protocol.js";
import { sanitizeText } from "./sanitize.js";

/** Facts the orchestrator holds itself. The sandbox supplies none of them. */
export interface TrustedInputs {
	commentPrefix: string;
	headSha: string;
	reviewer: ReviewerId;
	model: string;
	cost: number | undefined;
	validLinesByPath: Map<string, Set<number>>;
}

const line = (finding: Finding): string =>
	`${severityBadge(finding.severity)} ${finding.text}`;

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
	const body = [
		`### ${trusted.commentPrefix}`,
		summary,
		...(general.length > 0
			? [
					general
						.map((f) => `- ${line(f)} (${sanitizeText(f.agent)})`)
						.join("\n"),
				]
			: []),
		[
			`<!-- ai-review:sha=${trusted.headSha} -->`,
			`<!-- ai-review:reviewer=${trusted.reviewer} -->`,
			`<!-- ai-review:model=${trusted.model} -->`,
			`<!-- ai-review:findings=${general.length} -->`,
		].join("\n"),
		`---\n*Model: ${trusted.model} · ${cost} · [ai-review-bot](https://github.com/joeblackwaslike/ai-review-bot)*`,
	].join("\n\n");
	return {
		event: "COMMENT",
		body,
		summary,
		comments,
		metadata: {
			model: trusted.model,
			tier1Count: 0,
			tier2Skills: [],
			generalFindings: general.length,
			inlineComments: comments.length,
			cost: trusted.cost,
		},
		validLinesByPath: trusted.validLinesByPath,
	};
}
