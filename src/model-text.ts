import { stripForgedMarkers } from "./ledger/fingerprint.js";

const BASELINE_SYNTAX =
	/^(?=\|\s*(?:🔴|🟠|🟡|🟢)\s*\|)|^(?=>\s*-\s*(?:🔴|🟠|🟡|🟢))|^(?=Inline comments:)/gmu;

/**
 * Makes model-written prose inert before it is posted: `ai-review:` markers
 * are removed, and lines shaped like the badge rows, unanchored bullets and
 * `Inline comments:` line that `deriveBaseline` reads back get a zero-width
 * space so they no longer match.
 */
export function neutralizeModelText(text: string): string {
	return stripForgedMarkers(text).replaceAll(BASELINE_SYNTAX, "\u200B");
}

/** A single-line model-written title: markers removed, whitespace collapsed and pipes replaced so it cannot add cells to a table row. */
export function neutralizeModelTitle(title: string): string {
	return stripForgedMarkers(title)
		.replaceAll(/\s+/g, " ")
		.replaceAll("|", "¦")
		.trim();
}

/** A backtick fence longer than any backtick run in `code`, so `code` cannot close it. */
export function fenceFor(code: string): string {
	const longest = Math.max(
		0,
		...(code.match(/`+/g) ?? []).map((run) => run.length),
	);
	return "`".repeat(Math.max(3, longest + 1));
}
