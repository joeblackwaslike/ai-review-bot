import { reviewerFromLegacy } from "./reviewer-id.js";

const MARKER_LINE = /^<!--\s*ai-review:([\w-]+)=([^\s>]+)\s*-->\s*$/;
const MODEL_FOOTER = "*Model:";

/**
 * Reads the `ai-review:key=value` markers from the block that
 * `formatReviewBody` writes just above the `---` footer. Only lines that start
 * at column 0 and sit in one contiguous run count, so a quoted earlier review
 * or marker text inside the summary cannot be mistaken for the real block. A
 * key that appears twice is dropped. Returns null when the body has no such
 * block (a legacy body).
 */
export function readMetadataBlock(body: string): Map<string, string> | null {
	const lines = body.split("\n");
	let end = lines.length;
	for (let i = lines.length - 2; i >= 0; i--) {
		if (lines[i]?.trim() === "---" && lines[i + 1]?.startsWith(MODEL_FOOTER)) {
			end = i;
			break;
		}
	}
	while (end > 0 && lines[end - 1]?.trim() === "") end--;
	let start = end;
	while (start > 0 && MARKER_LINE.test(lines[start - 1] ?? "")) start--;
	if (start === end) return null;

	const values = new Map<string, string>();
	const duplicated = new Set<string>();
	for (const line of lines.slice(start, end)) {
		const m = MARKER_LINE.exec(line);
		if (!m?.[1] || m[2] === undefined) continue;
		if (values.has(m[1])) duplicated.add(m[1]);
		values.set(m[1], m[2]);
	}
	for (const key of duplicated) values.delete(key);
	return values;
}

/**
 * Whether `login` is the GitHub App account behind `appSlug` (REST reports App
 * accounts as `<slug>[bot]`). With no slug configured there is nothing to
 * check against, so every author passes, as it did before slugs were checked.
 */
export function isOwnBotLogin(
	login: string | null | undefined,
	appSlug: string | undefined,
): boolean {
	if (!appSlug) return true;
	return login?.toLowerCase() === `${appSlug.toLowerCase()}[bot]`;
}

/**
 * Whether a review body is this bot's own review. Several bots can post under
 * the same `### <prefix>` heading, so the heading must sit on its own unquoted
 * line. A `reviewer` marker then decides by equality, else a legacy `provider`
 * marker decides through `reviewerFromLegacy`, else (a legacy body with
 * neither) the review is ours.
 */
export function isOwnReview(
	body: string | null | undefined,
	o: {
		commentPrefix: string;
		reviewer: string;
		appSlug?: string | undefined;
		login?: string | null | undefined;
	},
): boolean {
	if (!body) return false;
	if (!isOwnBotLogin(o.login, o.appSlug)) return false;
	const heading = `### ${o.commentPrefix}`;
	if (!body.split("\n").some((line) => line.trimEnd() === heading))
		return false;
	const reviewer = readMetadataValue(body, "reviewer");
	if (reviewer !== undefined) return reviewer === o.reviewer;
	const provider = readMetadataValue(body, "provider");
	return provider === undefined || reviewerFromLegacy(provider) === o.reviewer;
}

/** One marker value: from the block, or by whole-body search for a legacy body. */
export function readMetadataValue(
	body: string,
	key: string,
): string | undefined {
	const block = readMetadataBlock(body);
	if (block) return block.get(key);
	return body.match(
		new RegExp(`<!--\\s*ai-review:${key}=([^\\s>]+)\\s*-->`),
	)?.[1];
}
