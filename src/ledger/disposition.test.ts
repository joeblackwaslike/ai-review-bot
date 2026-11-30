import { describe, expect, it } from "vitest";
import { classifyReplies, type DecisionReply } from "./disposition.js";

const reply = (
	body: string,
	author = "dev",
	createdAt = "2026-01-01",
): DecisionReply => ({ author, createdAt, body });
const anyone = () => true;

describe("classifyReplies", () => {
	it("classifies deferred", () => {
		const d = classifyReplies([reply("out of scope, follow-up PR")], anyone);
		expect(d?.status).toBe("deferred");
		expect(d?.reason).toBe("out of scope, follow-up PR");
		expect(d?.evidence).toEqual(["2026-01-01|out of scope, follow-up PR"]);
	});

	it("classifies rejected", () => {
		expect(classifyReplies([reply("intentional")], anyone)?.status).toBe(
			"rejected",
		);
		expect(classifyReplies([reply("kept as is")], anyone)?.status).toBe(
			"rejected",
		);
	});

	it("classifies fixed by sha but not by year", () => {
		expect(classifyReplies([reply("fixed in a1b2c3d4")], anyone)?.status).toBe(
			"fixed",
		);
		expect(classifyReplies([reply("shipped in 2024")], anyone)).toBeNull();
	});

	it("prefers deferred over rejected", () => {
		const d = classifyReplies(
			[reply("intentional"), reply("follow-up")],
			anyone,
		);
		expect(d?.status).toBe("deferred");
	});

	it("ignores non-deciders", () => {
		expect(
			classifyReplies([reply("intentional", "bot")], (r) => r.author === "dev"),
		).toBeNull();
	});

	it("stamps empty createdAt as unknown", () => {
		expect(
			classifyReplies([reply("intentional", "dev", "")], anyone)?.evidence,
		).toEqual(["unknown|intentional"]);
	});

	it("returns null when nothing matches", () => {
		expect(classifyReplies([reply("thanks")], anyone)).toBeNull();
	});

	describe("acknowledged", () => {
		const status = (body: string) =>
			classifyReplies([reply(body)], anyone)?.status ?? null;

		it("acknowledges an agreeing reply that promises a fix", () => {
			expect(status("good catch, will fix")).toBe("acknowledged");
			expect(status("You're right, I'll fix this")).toBe("acknowledged");
			expect(status("agreed \u2014 will address")).toBe("acknowledged");
			expect(status("You're right, I'll fix this.")).toBe("acknowledged");
		});

		it("lets a fix commit, a deferral or a rejection win", () => {
			expect(status("good catch, fixed in abc1234")).toBe("fixed");
			expect(status("good catch, will address later")).toBe("deferred");
			expect(status("good catch, will fix later")).toBe("deferred");
			expect(status("you're right but won't fix")).toBe("rejected");
		});

		it("treats every spelling of follow-up as deferred", () => {
			expect(status("Good catch! I'll fix this in a follow up")).toBe(
				"deferred",
			);
			expect(status("will do in a follow-up")).toBe("deferred");
			expect(status("will do in a followup")).toBe("deferred");
			expect(status("tracking it in the follow-ups list")).toBe("deferred");
		});

		it("does not read follow plus an up- word as a follow-up", () => {
			expect(status("good catch, I'll fix it to follow upstream")).toBe(
				"acknowledged",
			);
			expect(
				status("you're right, I'll update it to follow updated docs"),
			).toBe("acknowledged");
		});

		it("treats a fix promised for later, up to three words on, as deferred", () => {
			expect(status("Good catch, I'll fix this later")).toBe("deferred");
			expect(status("agreed, we'll fix it later")).toBe("deferred");
			expect(status("good catch, I'll address the parser bit later")).toBe(
				"deferred",
			);
		});

		it("treats gonna/going-to fix-later phrasing as deferred too", () => {
			expect(status("Good catch, gonna fix this later")).toBe("deferred");
			expect(status("good catch, I'm going to fix this later")).toBe(
				"deferred",
			);
		});

		it("turns fixed when a later reply cites the commit", () => {
			const d = classifyReplies(
				[reply("good catch, will fix"), reply("fixed in a1b2c3d4")],
				anyone,
			);
			expect(d?.status).toBe("fixed");
		});

		it("does not acknowledge hedges, negations or a promise without agreement", () => {
			expect(status("not sure this is right")).toBeNull();
			expect(status("agreed, not sure I'll fix it")).toBeNull();
			expect(status("agreed, we never said we'll fix it")).toBeNull();
			expect(status("will fix")).toBeNull();
		});

		it("does not acknowledge a disagreement that borrows agreeing words", () => {
			expect(
				status("makes sense, but I'll change it only if X breaks"),
			).toBeNull();
			expect(status("agreed, we depend on it")).toBeNull();
			expect(status("fair point, I don't think I'll fix it")).toBeNull();
			expect(status("we agreed earlier that I'll fix the rest")).toBeNull();
			expect(
				status("> good catch, will fix\n\nThat is not a regression"),
			).toBeNull();
		});

		it("ignores a reply from a non-decider", () => {
			const d = classifyReplies(
				[reply("good catch, will fix", "bot")],
				(r) => r.author !== "bot",
			);
			expect(d).toBeNull();
		});
	});
});

describe("bare fixed replies", () => {
	it.each([
		"fixed",
		"Done.",
		"Addressed!",
		"resolved",
	])("marks %s fixed and bare", (body) => {
		const d = classifyReplies([reply(body)], anyone);
		expect(d?.status).toBe("fixed");
		expect(d?.bare).toBe(true);
	});

	it("does not flag a commit-ref fix as bare", () => {
		const d = classifyReplies([reply("addressed in abc123d")], anyone);
		expect(d?.status).toBe("fixed");
		expect(d?.bare).toBeUndefined();
	});

	it.each([
		"not fixed",
		"fixed? no",
		"fixed?",
		"Fixed??",
		"> fixed",
		"this is not fixed yet",
	])("does not match %s", (body) => {
		expect(classifyReplies([reply(body)], anyone)).toBeNull();
	});

	it.each([
		"actually, this is not fixed",
		"still broken",
		"still an issue",
	])("lets a later %s reopen the entry", (later) => {
		const d = classifyReplies(
			[reply("fixed", "dev", "2026-01-01"), reply(later, "dev", "2026-01-02")],
			anyone,
		);
		expect(d).toBeNull();
	});

	it("lets a later bare fixed win over an earlier reopen", () => {
		const d = classifyReplies(
			[
				reply("still broken", "dev", "2026-01-01"),
				reply("done", "dev", "2026-01-02"),
			],
			anyone,
		);
		expect(d?.status).toBe("fixed");
	});

	it("keeps a commit-ref fix even when a later reply says not fixed", () => {
		const d = classifyReplies(
			[
				reply("fixed in a1b2c3d4", "dev", "2026-01-01"),
				reply("not fixed", "dev", "2026-01-02"),
			],
			anyone,
		);
		expect(d?.status).toBe("fixed");
	});

	it.each([
		"nope, still reproduces",
		"doesn't fix it",
		"doesn\u2019t fix it",
		"didn\u2019t work",
		"still happens",
		"regression",
	])("lets a later %s cancel an earlier bare fixed", (later) => {
		const d = classifyReplies(
			[reply("fixed", "dev", "2026-01-01"), reply(later, "dev", "2026-01-02")],
			anyone,
		);
		expect(d).toBeNull();
	});

	it("lets a later done win over an earlier will fix", () => {
		const d = classifyReplies(
			[
				reply("will fix", "dev", "2026-01-01"),
				reply("done", "dev", "2026-01-02"),
			],
			anyone,
		);
		expect(d?.bare).toBe(true);
	});

	it("breaks an equal-timestamp tie by input order", () => {
		const t = "2026-01-01";
		expect(
			classifyReplies(
				[reply("fixed", "dev", t), reply("still broken", "dev", t)],
				anyone,
			),
		).toBeNull();
		expect(
			classifyReplies(
				[reply("still broken", "dev", t), reply("fixed", "dev", t)],
				anyone,
			)?.bare,
		).toBe(true);
	});

	it("falls back to input order when createdAt is missing", () => {
		expect(
			classifyReplies(
				[reply("fixed", "dev", ""), reply("still broken", "dev", "")],
				anyone,
			),
		).toBeNull();
		expect(
			classifyReplies(
				[reply("still broken", "dev", ""), reply("fixed", "dev", "")],
				anyone,
			)?.bare,
		).toBe(true);
	});

	it.each([
		"Done, thanks!",
		"Fixed, thanks",
		"Done. Thank you",
	])("marks %s fixed and bare", (body) => {
		expect(classifyReplies([reply(body)], anyone)?.bare).toBe(true);
	});

	it("keeps an earlier won't fix ahead of a later bare done", () => {
		const d = classifyReplies(
			[
				reply("won't fix", "dev", "2026-01-01"),
				reply("done", "dev", "2026-01-02"),
			],
			anyone,
		);
		expect(d?.status).toBe("rejected");
	});

	it("reads a curly apostrophe in won\u2019t fix as rejected", () => {
		expect(classifyReplies([reply("won\u2019t fix")], anyone)?.status).toBe(
			"rejected",
		);
	});

	it.each([
		"thanks!",
		"lgtm",
		"ok",
		"\u{1F44D}",
		"\u2705",
		"+1",
		"Sounds good.",
		"ok thanks",
		"thanks, lgtm",
		"thx ty",
		"thanks \u{1F44D} lgtm",
		"thank you thanks",
	])("ignores a trailing %s when finding the newest reply", (chatter) => {
		const d = classifyReplies(
			[
				reply("Fixed.", "dev", "2026-01-01"),
				reply(chatter, "dev", "2026-01-02"),
			],
			anyone,
		);
		expect(d?.bare).toBe(true);
	});

	it("lets a real reply after Fixed. still cancel it", () => {
		const d = classifyReplies(
			[
				reply("Fixed.", "dev", "2026-01-01"),
				reply("still happens", "dev", "2026-01-02"),
			],
			anyone,
		);
		expect(d).toBeNull();
	});

	it.each([
		"Не исправлено",
		"まだ直っていない",
	])("does not treat %s as chatter", (later) => {
		const d = classifyReplies(
			[reply("Fixed.", "dev", "2026-01-01"), reply(later, "dev", "2026-01-02")],
			anyone,
		);
		expect(d).toBeNull();
	});

	it.each([
		["a long emoji run before words", `${"\u2705".repeat(10000)} still broken`],
		["a long punctuation run before a letter", `${"!".repeat(30000)}x`],
		["a long punctuation run after fixed", `fixed${"!".repeat(30000)}x`],
		["a long space run after fixed", `fixed${" ".repeat(30000)}x`],
	])("classifies %s quickly", (_name, later) => {
		const started = performance.now();
		classifyReplies(
			[reply("Fixed.", "dev", "2026-01-01"), reply(later, "dev", "2026-01-02")],
			anyone,
		);
		expect(performance.now() - started).toBeLessThan(200);
	});
});
