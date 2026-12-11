import type { FeedbackEvent, PostedCommentRecord, Verdict } from "./types.js";

export interface RawReaction {
	login: string;
	content: string;
	createdAtMs: number;
}

interface VerdictChange {
	reactor: string;
	verdict: Verdict;
	reactedAtMs: number;
}

// A Map, not an object literal: `content` is an unconstrained string, and plain
// object indexing walks the prototype chain — `content: "toString"` would return
// a truthy function and be emitted as a verdict.
const VERDICT_BY_REACTION = new Map<string, Verdict>([
	["+1", "up"],
	["-1", "down"],
	["confused", "confused"],
]);

/** Pure: reduce current reactions to one verdict per reactor (latest verdict-bearing reaction
 * wins), then diff against the last-seen map. New/changed verdicts become changes; removals
 * drop from the map but emit no change. */
export function computeReactionDelta(
	current: RawReaction[],
	lastSeen: Record<string, Verdict>,
): { changes: VerdictChange[]; lastSeen: Record<string, Verdict> } {
	const latest = new Map<string, { verdict: Verdict; reactedAtMs: number }>();
	for (const r of current) {
		const verdict = VERDICT_BY_REACTION.get(r.content);
		if (!verdict) continue;
		const prev = latest.get(r.login);
		if (!prev || r.createdAtMs > prev.reactedAtMs) {
			latest.set(r.login, { verdict, reactedAtMs: r.createdAtMs });
		}
	}

	const changes: VerdictChange[] = [];
	const nextLastSeen: Record<string, Verdict> = {};
	for (const [login, { verdict, reactedAtMs }] of latest) {
		nextLastSeen[login] = verdict;
		if (lastSeen[login] !== verdict)
			changes.push({ reactor: login, verdict, reactedAtMs });
	}
	return { changes, lastSeen: nextLastSeen };
}

export interface OctokitLike {
	request: (
		route: string,
		params: Record<string, unknown>,
	) => Promise<{ data: unknown }>;
}

interface RawReactionResponse {
	user: { login: string } | null;
	content: string;
	created_at: string;
}

/** Fetch a comment's reactions and return the new verdict events + the new last-seen map. */
export async function diffReactions(
	octokit: OctokitLike,
	record: PostedCommentRecord,
	nowMs: number,
): Promise<{ events: FeedbackEvent[]; lastSeen: Record<string, Verdict> }> {
	// Route depends on the surface: an inline review comment lives under
	// pulls/comments, while the carrier is an ordinary issue comment. Asking the
	// wrong endpoint 404s, which would silently drop every review-level rating.
	const route =
		record.surface === "carrier"
			? "GET /repos/{owner}/{repo}/issues/comments/{comment_id}/reactions"
			: "GET /repos/{owner}/{repo}/pulls/comments/{comment_id}/reactions";

	// Single page of up to 100 reactions — a single comment never realistically
	// accrues more, so we deliberately skip pagination here (unlike the persist path).
	const res = await octokit.request(route, {
		owner: record.owner,
		repo: record.repo,
		comment_id: record.commentId,
		per_page: 100,
	});
	const raw: RawReaction[] = (res.data as RawReactionResponse[]).map((x) => {
		const ts = Date.parse(x.created_at);
		return {
			login: x.user?.login ?? "unknown",
			content: x.content,
			createdAtMs: Number.isFinite(ts) ? ts : nowMs,
		};
	});

	const { changes, lastSeen } = computeReactionDelta(
		raw,
		record.lastSeenReactions,
	);
	const events: FeedbackEvent[] = changes.map((c) => ({
		commentId: record.commentId,
		...(record.surface === undefined ? {} : { surface: record.surface }),
		provider: record.provider,
		reviewer: record.reviewer,
		owner: record.owner,
		repo: record.repo,
		pr: record.pr,
		path: record.path,
		line: record.line,
		skills: record.skills,
		title: record.title,
		verdict: c.verdict,
		reactor: c.reactor,
		reactedAtMs: c.reactedAtMs,
		capturedAtMs: nowMs,
	}));
	return { events, lastSeen };
}
