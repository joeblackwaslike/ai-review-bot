import { sql } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { commentKey } from "../comment-key.js";
import { type Discard, discardKey } from "../discards.js";
import {
	capturePostedReview,
	carrierBody,
	carrierMarker,
	type PostedComment,
	type Provenance,
	pairWithProvenance,
	parsePostedAt,
	persistDiscards,
} from "./capture.js";
import { createTestDb } from "./db/testing.js";

function comment(over: Partial<PostedComment> & { id: number }): PostedComment {
	return {
		path: "src/x.ts",
		line: 10,
		body: "**a finding**\n\ntext",
		pull_request_review_id: 900,
		...over,
	};
}

const provenance: Provenance = new Map([
	[
		commentKey({ path: "src/x.ts", line: 10, title: "a finding" }),
		{ skills: ["code-reviewer.md"], title: "a finding", severity: "P2" },
	],
]);

describe("pairWithProvenance", () => {
	it("pairs a posted comment with the provenance for its location", () => {
		const paired = pairWithProvenance([comment({ id: 1 })], 900, provenance);
		expect(paired).toHaveLength(1);
		expect(paired[0]).toMatchObject({
			skills: ["code-reviewer.md"],
			title: "a finding",
			severity: "P2",
		});
	});

	it("ignores comments belonging to a different review", () => {
		expect(
			pairWithProvenance(
				[comment({ id: 1, pull_request_review_id: 111 })],
				900,
				provenance,
			),
		).toEqual([]);
	});

	// The catalog is a join target; a row naming nothing cannot be matched to
	// feedback later, so it is better absent than present-and-empty.
	it("skips a comment with no provenance rather than cataloguing an empty title", () => {
		expect(
			pairWithProvenance(
				[comment({ id: 1, path: "src/other.ts", line: 3 })],
				900,
				provenance,
			),
		).toEqual([]);
	});

	it("picks the entry for each comment when two share a line", () => {
		const shared: Provenance = new Map([
			[
				commentKey({ path: "src/x.ts", line: 10, title: "first claim" }),
				{ skills: ["a.md"], title: "first claim", severity: "P1" },
			],
			[
				commentKey({ path: "src/x.ts", line: 10, title: "second claim" }),
				{ skills: ["b.md"], title: "second claim", severity: "P3" },
			],
		]);
		const paired = pairWithProvenance(
			[
				comment({ id: 1, body: "🟡 **P2**\n\n**second claim**\n\nx" }),
				comment({ id: 2, body: "🟡 **P2**\n\n**first claim**\n\nx" }),
			],
			900,
			shared,
		);
		expect(paired.map((p) => [p.comment.id, p.skills])).toEqual([
			[1, ["b.md"]],
			[2, ["a.md"]],
		]);
	});

	it.each([
		"Preserve **raw** bytes",
		"Unpacking `**kwargs`",
		"multi\nline title",
	])("pairs a comment whose title does not survive parsing: %s", (title) => {
		const prov: Provenance = new Map([
			[
				commentKey({ path: "src/x.ts", line: 10, title }),
				{ skills: ["a.md"], title, severity: "P2" },
			],
		]);
		const paired = pairWithProvenance(
			[comment({ id: 1, body: `🟡 **P2**\n\n**${title}**\n\ntext` })],
			900,
			prov,
		);
		expect(paired.map((p) => p.title)).toEqual([title]);
	});

	it("keeps every comment that matches, not just the first", () => {
		const multi: Provenance = new Map([
			[
				commentKey({ path: "src/x.ts", line: 10, title: "t1" }),
				{ skills: ["a.md"], title: "t1", severity: "P3" },
			],
			[
				commentKey({ path: "src/x.ts", line: 20, title: "t2" }),
				{ skills: ["b.md"], title: "t2", severity: "P1" },
			],
		]);
		const paired = pairWithProvenance(
			[
				comment({ id: 1, body: "**t1**\n\nx" }),
				comment({ id: 2, line: 20, body: "**t2**\n\nx" }),
			],
			900,
			multi,
		);
		expect(paired.map((p) => p.title)).toEqual(["t1", "t2"]);
	});
});

describe("carrierBody", () => {
	it("carries the summary and teaches all three reactions", () => {
		const body = carrierBody("ai-review", "Looks broadly fine.");
		expect(body).toContain("Looks broadly fine.");
		for (const reaction of ["👍", "👎", "😕"]) {
			expect(body).toContain(reaction);
		}
	});

	it("asks for a reason alongside the ambiguous reaction", () => {
		expect(carrierBody("ai-review", "s")).toContain("a reply saying why");
	});

	it("degrades to a placeholder rather than rendering an empty section", () => {
		expect(carrierBody("ai-review", "   ")).toContain("_(no summary)_");
	});

	// The carrier sits directly under the review it rates. Repeating the review
	// verbatim — findings table, activated skills, cost footer and all — reads as
	// the bot having posted the same review twice.
	it("carries the prose and a link, not a second copy of the review", () => {
		const body = carrierBody(
			"ai-review",
			"One issue worth a look.",
			"https://github.com/o/r/pull/1#pullrequestreview-42",
		);
		expect(body).toContain("One issue worth a look.");
		expect(body).toContain("#pullrequestreview-42");
		expect(body).not.toContain("| Sev | Finding |");
		expect(body).not.toContain("*Model:");
	});
});

describe("parsePostedAt", () => {
	it("uses GitHub's timestamp when present", () => {
		expect(parsePostedAt("2026-07-30T12:00:00Z")).toEqual(
			new Date("2026-07-30T12:00:00Z"),
		);
	});

	// A retry or a delayed capture must not shift when a finding appears to have
	// been raised — the corpus is time-series data and the ordering matters.
	it("falls back to now when the timestamp is absent", () => {
		expect(parsePostedAt(undefined).getTime()).toBeGreaterThan(0);
	});

	it("falls back rather than writing an Invalid Date into a NOT NULL column", () => {
		expect(Number.isNaN(parsePostedAt("not-a-date").getTime())).toBe(false);
	});
});

describe("carrier comment reuse", () => {
	function deps(
		existing: { id: number; body?: string; user?: { login: string } }[],
	) {
		const calls: string[] = [];
		const octokit = {
			paginate: async (route: string) => {
				calls.push(route);
				return route.includes("/issues/") ? existing : [];
			},
			request: async (route: string) => {
				calls.push(route);
				return { data: { id: 999 } };
			},
		};
		return { calls, octokit };
	}

	const base = {
		db: {} as never,
		owner: "o",
		repo: "r",
		pr: 1,
		reviewId: 900,
		headSha: "sha",
		reviewer: "claude",
		provenance: new Map(),
		summary: "s",
		commentPrefix: "ai-review",
		postCarrier: true,
	};

	it("creates a carrier when none exists", async () => {
		const { calls, octokit } = deps([]);
		const out = await capturePostedReview({
			...base,
			octokit: octokit as never,
		});
		expect(out.carrierCommentId).toBe(999);
		expect(calls.some((c) => c.startsWith("POST"))).toBe(true);
	});

	// A PR with six review rounds would otherwise carry six carriers, scattering
	// the review-level reactions across all of them.
	it("updates the existing carrier instead of posting another", async () => {
		const { calls, octokit } = deps([
			{ id: 42, body: `${carrierMarker("ai-review")}\nold` },
		]);
		const out = await capturePostedReview({
			...base,
			octokit: octokit as never,
		});
		expect(out.carrierCommentId).toBe(42);
		expect(calls.some((c) => c.startsWith("PATCH"))).toBe(true);
		expect(calls.some((c) => c.startsWith("POST"))).toBe(false);
	});

	it("does not adopt a carrier marker planted by another author", async () => {
		const { calls, octokit } = deps([
			{
				id: 13,
				body: `${carrierMarker("ai-review")}\nplanted`,
				user: { login: "mallory" },
			},
		]);
		const out = await capturePostedReview({
			...base,
			appSlug: "anthropicreviewbot",
			octokit: octokit as never,
		});
		expect(out.carrierCommentId).toBe(999);
		expect(calls.some((c) => c.startsWith("PATCH"))).toBe(false);
	});

	it("ignores another bot's comments when looking for its own carrier", async () => {
		const { calls, octokit } = deps([{ id: 7, body: "coderabbit summary" }]);
		await capturePostedReview({ ...base, octokit: octokit as never });
		expect(calls.some((c) => c.startsWith("POST"))).toBe(true);
	});

	// The finding catalog is built after the carrier block, and a finding that
	// was never catalogued has no second chance — whereas the carrier can be
	// re-registered on the next round.
	it("still catalogues findings when carrier registration fails", async () => {
		const { octokit } = deps([]);
		const out = await capturePostedReview({
			...base,
			octokit: octokit as never,
			onCarrier: async () => {
				throw new Error("kv down");
			},
		});
		expect(out.carrierCommentId).toBe(999);
	});

	it("posts nothing when the carrier is disabled", async () => {
		const { calls, octokit } = deps([]);
		const out = await capturePostedReview({
			...base,
			postCarrier: false,
			octokit: octokit as never,
		});
		expect(out.carrierCommentId).toBeNull();
		expect(
			calls.some((c) => c.startsWith("POST") || c.startsWith("PATCH")),
		).toBe(false);
	});
});

describe("persistDiscards", () => {
	const open: Discard = {
		reason: "SUPPRESSED_OPEN",
		code: null,
		disposition: "held",
		title: "Missing null check",
		path: "src/a.ts",
		line: 12,
		severity: "P2",
		skill: "code-reviewer.md",
		reviewer: "codex",
	};
	const offDiff: Discard = {
		reason: "OFF_DIFF",
		code: "OFF_DIFF_PATH",
		disposition: "dropped",
		title: "Unanchored claim",
		path: null,
		line: null,
		severity: null,
		skill: null,
		reviewer: "codex",
	};

	it("writes one row per discard with the review sha and natural key", async () => {
		const db = await createTestDb();
		await persistDiscards({
			db,
			owner: "o",
			repo: "r",
			pr: 7,
			headSha: "abc123",
		})([open, offDiff]);

		const r = await db.execute(
			sql`select provider, owner, repo, pr, review_sha, reason, code, disposition,
				natural_key, path, line, severity, title, skill
				from finding_discards order by title`,
		);
		expect(r.rows).toEqual([
			{
				provider: "openai",
				owner: "o",
				repo: "r",
				pr: 7,
				review_sha: "abc123",
				reason: "SUPPRESSED_OPEN",
				code: null,
				disposition: "held",
				natural_key: discardKey(open),
				path: "src/a.ts",
				line: 12,
				severity: "P2",
				title: "Missing null check",
				skill: "code-reviewer.md",
			},
			{
				provider: "openai",
				owner: "o",
				repo: "r",
				pr: 7,
				review_sha: "abc123",
				reason: "OFF_DIFF",
				code: "OFF_DIFF_PATH",
				disposition: "dropped",
				natural_key: discardKey(offDiff),
				path: null,
				line: null,
				severity: null,
				title: "Unanchored claim",
				skill: null,
			},
		]);
	});

	it("writes nothing for an empty batch", async () => {
		const db = await createTestDb();
		await persistDiscards({ db, owner: "o", repo: "r", pr: 7, headSha: "a" })(
			[],
		);
		const r = await db.execute(
			sql`select count(*)::int as n from finding_discards`,
		);
		expect(r.rows).toEqual([{ n: 0 }]);
	});
});
