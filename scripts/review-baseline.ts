import { execFileSync } from "node:child_process";
import {
	type BaselineComment,
	type BaselineSeverity,
	classifyRepeats,
} from "../src/baseline/classify.js";

const BOT_PREFIXES = [
	"anthropicreviewbot[bot]",
	"codexreviewbot[bot]",
	"geminireviewbot[bot]",
];

type ReviewComment = {
	user: { login: string };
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
	!Number.isInteger(limit) ||
	limit < 1 ||
	limit > 100
) {
	console.error(
		"usage: bun scripts/review-baseline.ts <owner/repo> [--limit 1-100]",
	);
	process.exit(1);
}

const pulls = ghJson<{ number: number; title: string }[]>(
	`repos/${repo}/pulls?state=all&per_page=${limit}`,
);

for (const pull of pulls) {
	const raw = gh<ReviewComment>(
		`repos/${repo}/pulls/${pull.number}/comments`,
	).filter((c) => c.in_reply_to_id == null);
	const reviewIds = new Map<string, number[]>();
	for (const c of raw) {
		const bot = botOf(c.user.login);
		if (!bot || c.pull_request_review_id === null) continue;
		const ids = reviewIds.get(bot) ?? [];
		if (!ids.includes(c.pull_request_review_id))
			ids.push(c.pull_request_review_id);
		reviewIds.set(bot, ids);
	}
	const comments: BaselineComment[] = [];
	for (const c of raw) {
		const bot = botOf(c.user.login);
		if (!bot || c.pull_request_review_id === null) continue;
		const ids = [...(reviewIds.get(bot) ?? [])].sort((a, b) => a - b);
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
		const key = `r${c.round}/${c.severity}`;
		bySeverity.set(key, (bySeverity.get(key) ?? 0) + 1);
	}
	const blocking = comments.filter(
		(c) => c.severity === "P0" || c.severity === "P1",
	).length;
	const share = classifyRepeats(comments).repeatShare;
	console.log(
		`#${pull.number} rounds[${rounds.join(" ") || "none"}] comments[${[...bySeverity].map(([k, n]) => `${k}:${n}`).join(" ") || "none"}] repeat=${(share * 100).toFixed(0)}% p0p1=${blocking}`,
	);
}
