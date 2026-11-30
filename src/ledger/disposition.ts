export interface DecisionReply {
	author: string;
	createdAt: string;
	body: string;
	authorAssociation?: string;
	isBot?: boolean;
}

export interface ReplyDisposition {
	status: "deferred" | "rejected" | "fixed" | "acknowledged";
	reason: string;
	evidence: string[];
	/** Set when only a bare "fixed" reply, with no commit reference, settled it. */
	bare?: boolean;
}

const FIX_VERBS =
	"will|i'?ll|i'?m going to|i am going to|going to|gonna|we'?ll";
const LATER_WINDOW = "(?:\\w+\\s+){0,3}?later";

export const DEFERRED = new RegExp(
	`\\bfollow[- ]?ups?\\b|out of scope|separate pr|later pr|\\b(?:${FIX_VERBS})\\s+(?:address|fix)\\s+${LATER_WINDOW}\\b|tracked in`,
	"i",
);
export const REJECTED =
	/\bintentional(ly)?\b|\bno change\b|\bby design\b|no defect|working as intended|won'?t fix|not a (bug|problem|issue)|\bkept (it |this )?as[- ]is\b|\balready done\b/i;
export const FIX_REF =
	/\bfixed in\b|\b(?=[0-9a-f]*\d)(?=[0-9a-f]*[a-f])[0-9a-f]{7,40}\b/i;

/** A short reply that says only fixed, done, addressed or resolved. */
export const BARE_FIXED =
	/^[^\w>]*(?:(?:all\s+)?(?:fixed|done|addressed|resolved))(?:[\s,.!-]+(?:now|thanks|thank you))?[^\w?]*$/i;
const AGREES =
	/(?:^|[.!?\n]\s*)(?:good catch|you'?re (?:absolutely |totally )?right|agreed|makes sense|fair point|thanks for catching)\b/gi;
const PROMISES_FIX = new RegExp(
	`\\b(?:${FIX_VERBS})\\s+(?:fix|address|handle|update|change|resolve|patch|take care of)\\b(?!\\s+${LATER_WINDOW}\\b)`,
	"gi",
);
const NEGATED_BEFORE =
	/\b(?:don'?t|do not|won'?t|will not|not|never|wouldn'?t)\W+(?:\w+\W+){0,3}$/i;

/** An agreeing reply that promises a fix but cites no commit. The agreement
 * opens the reply or a sentence, the promise is forward-looking and not
 * negated, no "but" sits between them, and quoted lines are ignored. */
export const ACKNOWLEDGED = {
	test(body: string): boolean {
		const text = body
			.split("\n")
			.filter((l) => !l.trimStart().startsWith(">"))
			.join("\n");
		for (const agree of text.matchAll(AGREES)) {
			const rest = text.slice(agree.index + agree[0].length);
			for (const promise of rest.matchAll(PROMISES_FIX)) {
				const gap = rest.slice(0, promise.index);
				if (/\bbut\b/i.test(gap) || NEGATED_BEFORE.test(gap)) continue;
				return true;
			}
		}
		return false;
	},
};

const PATTERNS: [ReplyDisposition["status"], { test(s: string): boolean }][] = [
	["deferred", DEFERRED],
	["rejected", REJECTED],
	["fixed", FIX_REF],
	["acknowledged", ACKNOWLEDGED],
];

export function classifyReplies(
	replies: DecisionReply[],
	isDecider: (r: DecisionReply) => boolean,
): ReplyDisposition | null {
	const deciders = replies.filter(isDecider);
	for (const [status, re] of PATTERNS) {
		if (status === "acknowledged") {
			const bare = classifyBare(deciders);
			if (bare) return bare;
		}
		const hits = deciders.filter((r) => re.test(straightQuotes(r.body)));
		if (hits.length) {
			return {
				status,
				reason: hits[0].body,
				evidence: hits.map((r) => `${r.createdAt || "unknown"}|${r.body}`),
			};
		}
	}
	return null;
}

const straightQuotes = (text: string): string => text.replaceAll("\u2019", "'");

const CHATTER_WORDS = new Set([
	"thanks",
	"thank you",
	"thx",
	"ty",
	"lgtm",
	"ok",
	"okay",
	"sounds good",
	"+1",
	"nice",
	"great",
]);
const WORD_CHAR = /[\p{L}\p{N}]/u;

const isChatter = (body: string): boolean => {
	const text = body.toLowerCase();
	let start = 0;
	let end = text.length;
	while (
		start < end &&
		!WORD_CHAR.test(text[start] as string) &&
		text[start] !== "+"
	)
		start += 1;
	while (end > start && !WORD_CHAR.test(text[end - 1] as string)) end -= 1;
	if (start === end) return !WORD_CHAR.test(text);
	return CHATTER_WORDS.has(text.slice(start, end));
};

const isNewer = (a: DecisionReply, b: DecisionReply): boolean =>
	!a.createdAt || !b.createdAt || a.createdAt >= b.createdAt;

function classifyBare(deciders: DecisionReply[]): ReplyDisposition | null {
	let newest: DecisionReply | undefined;
	for (const r of deciders)
		if (!isChatter(r.body) && (!newest || isNewer(r, newest))) newest = r;
	if (!newest || !BARE_FIXED.test(newest.body)) return null;
	return {
		status: "fixed",
		reason: newest.body,
		evidence: [`${newest.createdAt || "unknown"}|${newest.body}`],
		bare: true,
	};
}
