import type { ReviewMarkers } from "./markers.js";

const field = (
	values: (number | undefined)[],
	render: (n: number) => string,
): string => {
	const known = values.filter((v): v is number => v !== undefined);
	if (known.length === 0) return "n/a";
	const total = render(known.reduce((a, b) => a + b, 0));
	const unknown = values.length - known.length;
	return unknown === 0 ? total : `${total}+ (${unknown} unknown)`;
};

/**
 * Summarizes spend across a bot's reviews, keeping reviews without markers
 * distinct from zero: partial sums read as lower bounds, none as n/a.
 */
export const formatSpend = (markers: ReviewMarkers[]): string => {
	const cost = field(
		markers.map((m) => m.cost),
		(n) => `$${n.toFixed(2)}`,
	);
	const agents = field(
		markers.map((m) => m.agents),
		String,
	);
	const tokens = field(
		markers.map((m) => m.tokens),
		String,
	);
	return `cost=${cost} agents=${agents} tokens=${tokens}`;
};
