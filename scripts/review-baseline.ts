import { execFileSync } from "node:child_process";
import {
	type BaselineComment,
	type BaselineSeverity,
	classifyRepeats,
} from "../src/baseline/classify.js";
import { parseReviewMarkers } from "../src/baseline/markers.js";

const BOT_PREFIXES = [
	"anthropicreviewbot[bot]",
	"codexreviewbot[bot]",
	"geminireviewbot[bot]",
];

type Account = { login: string } | null;

type PullReview = {
	id: number;
	user: Account;
	state: string;
	body: string | null;
};

type ClosedPull = {
	number: number;
	merged_at: string | null;
	updated_at: string;
};

type ReviewComment = {
	user: Account;
	pull_request_review_id: number | null;
	in_reply_to_id?: number | null;
	body: string;
};

const ghJson = <T>(...args: string[]): T =>
	JSON.parse(
		execFileSync("gh", ["api", ...args], {
			encoding: "utf8",
			maxBuffer: 64 * 1024 * 1024,
		}),
	) as T;

const gh = <T>(path: string): T[] =>
	ghJson<T[][]>("--paginate", "--slurp", path).flat();

const botOf = (login: string): string | undefined =>
	BOT_PREFIXES.find((prefix) => login.startsWith(prefix));

const severityOf = (body: string): BaselineSeverity => {
	const match = /\*\*(P[0-3])\*\*/.exec(body);
	return (match?.[1] as BaselineSeverity | undefined) ?? "unknown";
};

const titleOf = (body: string): string =>
	/\*\*([^*\n]{4,})\*\*/.exec(body.replace(/\*\*P[0-3]\*\*/, ""))?.[1] ?? "";

const [repo, ...flags] = process.argv.slice(2);
const limitFlag = flags.indexOf("--limit");
const limit = limitFlag >= 0 ? Number(flags[limitFlag + 1]) : 30;
if (
	!repo ||
	!/^[\w.-]+\/[\w.-]+$/.test(repo) ||
	repo.split("/").some((part) => part === "." || part === "..") ||
	!Number.isInteger(limit) ||
	limit < 1 ||
	limit > 100
) {
	console.error(
		"usage: bun scripts/review-baseline.ts <owner/repo> [--limit 1-100]",
	);
	process.exit(1);
}

const mergedPulls = (): ClosedPull[] => {
	const merged: ClosedPull[] = [];
	const newestFirst = (a: ClosedPull, b: ClosedPull) =>
		(b.merged_at ?? "").localeCompare(a.merged_at ?? "");
	for (let page = 1; ; page += 1) {
		const batch = ghJson<ClosedPull[]>(
			`repos/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`,
		);
		if (batch.length === 0) break;
		merged.push(...batch.filter((pull) => pull.merged_at !== null));
		merged.sort(newestFirst);
		const cutoff = merged[limit - 1]?.merged_at;
		const oldestSeen = batch[batch.length - 1]?.updated_at ?? "";
		if (cutoff && oldestSeen <= cutoff) break;
	}
	return merged.slice(0, limit);
};

const sum = (values: (number | undefined)[]): number =>
	values.reduce<number>((total, v) => total + (v ?? 0), 0);

for (const pull of mergedPulls()) {
	const raw = gh<ReviewComment>(
		`repos/${repo}/pulls/${pull.number}/comments`,
	).filter((c) => c.in_reply_to_id == null && c.user);
	const botReviews = new Map<string, PullReview[]>();
	for (const review of gh<PullReview>(
		`repos/${repo}/pulls/${pull.number}/reviews`,
	)) {
		const bot = review.user && botOf(review.user.login);
		if (!bot || review.state === "PENDING") continue;
		botReviews.set(bot, [...(botReviews.get(bot) ?? []), review]);
	}
	const reviewIds = new Map(
		[...botReviews].map(([bot, reviews]) => [
			bot,
			reviews.map((r) => r.id).sort((a, b) => a - b),
		]),
	);
	const spend = [...botReviews].map(([bot, reviews]) => {
		const markers = reviews.map((r) => parseReviewMarkers(r.body ?? ""));
		const cost = sum(markers.map((m) => m.cost)).toFixed(2);
		const agents = sum(markers.map((m) => m.agents));
		const tokens = sum(markers.map((m) => m.tokens));
		return `${bot}[cost=$${cost} agents=${agents} tokens=${tokens}]`;
	});
	const comments: BaselineComment[] = [];
	for (const c of raw) {
		const bot = c.user && botOf(c.user.login);
		if (!bot || c.pull_request_review_id === null) continue;
		const ids = [...(reviewIds.get(bot) ?? [])].sort((a, b) => a - b);
		if (!ids.includes(c.pull_request_review_id)) continue;
		comments.push({
			bot,
			severity: severityOf(c.body),
			round: ids.indexOf(c.pull_request_review_id) + 1,
			title: titleOf(c.body),
			body: c.body,
		});
	}
	const rounds = [...reviewIds].map(([bot, ids]) => `${bot}=${ids.length}`);
	const bySeverity = new Map<string, number>();
	for (const c of comments) {
		const key = `${c.bot}/r${c.round}/${c.severity}`;
		bySeverity.set(key, (bySeverity.get(key) ?? 0) + 1);
	}
	const blocking = comments.filter(
		(c) => c.severity === "P0" || c.severity === "P1",
	).length;
	const share = classifyRepeats(comments).repeatShare;
	console.log(
		`#${pull.number} rounds[${rounds.join(" ") || "none"}] comments[${[...bySeverity].map(([k, n]) => `${k}:${n}`).join(" ") || "none"}] repeat=${(share * 100).toFixed(0)}% p0p1=${blocking} spend[${spend.join(" ") || "none"}]`,
	);
}
