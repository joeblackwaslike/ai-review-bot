export type BaselineSeverity = "P0" | "P1" | "P2" | "P3" | "unknown";

export type BaselineComment = {
	bot: string;
	severity: BaselineSeverity;
	round: number;
	title: string;
	body: string;
};

const REPEAT_THRESHOLD = 0.3;

const tokens = (comment: BaselineComment): Set<string> =>
	new Set(
		`${comment.title} ${comment.body}`
			.toLowerCase()
			.split(/[^a-z0-9]+/)
			.filter(Boolean),
	);

const jaccard = (a: Set<string>, b: Set<string>): number => {
	if (a.size === 0 && b.size === 0) return 0;
	let shared = 0;
	for (const token of a) if (b.has(token)) shared += 1;
	return shared / (a.size + b.size - shared);
};

/**
 * Share of comments that repeat an earlier-round comment from the same bot
 * (title+body token Jaccard of at least 0.3).
 */
export const classifyRepeats = (
	comments: BaselineComment[],
): { repeatShare: number } => {
	if (comments.length === 0) return { repeatShare: 0 };
	const tokenSets = comments.map(tokens);
	const repeats = comments.filter((comment, i) =>
		comments.some(
			(earlier, j) =>
				earlier.bot === comment.bot &&
				earlier.round < comment.round &&
				jaccard(tokenSets[i] as Set<string>, tokenSets[j] as Set<string>) >=
					REPEAT_THRESHOLD,
		),
	).length;
	return { repeatShare: repeats / comments.length };
};
