import { beforeEach, describe, expect, it, vi } from "vitest";

const publishJSON = vi.hoisted(() => vi.fn());
const verify = vi.hoisted(() => vi.fn());
vi.mock("@upstash/qstash", () => ({
	Client: vi.fn(() => ({ publishJSON })),
	Receiver: vi.fn(() => ({ verify })),
}));

import { Client } from "@upstash/qstash";
import type { AppConfig } from "./config.js";
import {
	dedupId,
	fallbackDedupId,
	type ReviewRunMessage,
	reviewerOfMessage,
	scheduleReview,
	verifyQStashSignature,
} from "./scheduler.js";

const at = <T>(items: T[], index: number): T => {
	const item = items[index];
	if (item === undefined) {
		throw new Error(`no element at index ${index}`);
	}
	return item;
};

beforeEach(() => {
	vi.clearAllMocks();
});

const cfg = {
	qstashToken: "tok",
	qstashCurrentSigningKey: "cur",
	qstashNextSigningKey: "nxt",
	publicUrl: "https://example.test",
} as unknown as AppConfig;

const msg = {
	reviewer: "claude",
	provider: "anthropic",
	owner: "o",
	repo: "r",
	pullNumber: 7,
	headSha: "abc",
	action: "synchronize",
	installationId: 1,
	runId: "01JTESTRUNID0000000000000A",
};

describe("scheduleReview", () => {
	it("publishes a delayed JSON message to the review-run URL with a per-head dedup id", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m1" });
		const out = await scheduleReview(cfg, msg, 300);
		expect(out).toEqual({ messageId: "m1" });
		expect(publishJSON).toHaveBeenCalledWith(
			expect.objectContaining({
				url: "https://example.test/api/github/review-run",
				body: msg,
				delay: 300,
				deduplicationId: "claude-o-r-7-abc",
			}),
		);
	});
	it("publishes with no delay field at all when the delay is 0", async () => {
		publishJSON.mockResolvedValue({ messageId: "m0" });
		for (const zero of [0, 0.4, -5, Number.NaN]) {
			publishJSON.mockClear();
			await scheduleReview(cfg, msg, zero);
			const arg = at(publishJSON.mock.calls, 0)[0];
			expect(arg).not.toHaveProperty("delay");
			expect(arg.url).toBe("https://example.test/api/github/review-run");
		}
	});

	it("builds a QStash-safe dedup id (no ':' or '/') even for realistic owner/repo/sha", async () => {
		// QStash rejects ':' in deduplicationId — the original "provider:owner/repo:pr:sha"
		// form failed every publish with `DeduplicationId cannot contain ':'`, silently
		// forcing the inline fallback. The id must be [A-Za-z0-9_-] only.
		publishJSON.mockResolvedValueOnce({ messageId: "m1" });
		await scheduleReview(
			cfg,
			{
				...msg,
				owner: "joeblackwaslike",
				repo: "ai.review.bot",
				pullNumber: 28,
				headSha: "f7633ba",
			},
			300,
		);
		const dedupId = at(publishJSON.mock.calls, 0)[0].deduplicationId as string;
		expect(dedupId).toMatch(/^[A-Za-z0-9_-]+$/);
		expect(dedupId).not.toContain(":");
		expect(dedupId).toBe("claude-joeblackwaslike-ai-review-bot-28-f7633ba");
	});
	it("returns null when QStash is unconfigured (caller falls back to inline)", async () => {
		const out = await scheduleReview(
			{ ...cfg, qstashToken: undefined },
			msg,
			300,
		);
		expect(out).toBeNull();
		expect(publishJSON).not.toHaveBeenCalled();
	});
	it("returns null on PARTIAL config (signing keys missing) so the review isn't published-then-401-dropped", async () => {
		const out = await scheduleReview(
			{ ...cfg, qstashCurrentSigningKey: undefined },
			msg,
			300,
		);
		expect(out).toBeNull();
		expect(publishJSON).not.toHaveBeenCalled();
	});
	it("returns null when publish throws (QStash outage → inline fallback, never drops)", async () => {
		publishJSON.mockRejectedValueOnce(new Error("qstash down"));
		const out = await scheduleReview(cfg, msg, 300);
		expect(out).toBeNull();
	});
	it("passes the region baseUrl to the QStash Client when qstashUrl is set", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m1" });
		await scheduleReview(
			{ ...cfg, qstashUrl: "https://qstash-us-east-1.upstash.io" },
			msg,
			300,
		);
		expect(Client).toHaveBeenCalledWith({
			token: "tok",
			baseUrl: "https://qstash-us-east-1.upstash.io",
		});
	});
	it("omits baseUrl when qstashUrl is unset (SDK default + QSTASH_URL env fallback)", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m1" });
		await scheduleReview(cfg, msg, 300);
		expect(Client).toHaveBeenCalledWith({ token: "tok" });
	});
	it("strips a trailing slash from publicUrl so publish/verify URLs match", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m1" });
		await scheduleReview(
			{ ...cfg, publicUrl: "https://example.test/" },
			msg,
			300,
		);
		expect(publishJSON).toHaveBeenCalledWith(
			expect.objectContaining({
				url: "https://example.test/api/github/review-run",
			}),
		);
	});
});

describe("reviewerOfMessage", () => {
	const base = { owner: "o", repo: "r", pullNumber: 1, headSha: "s" } as const;
	const m = (extra: Partial<ReviewRunMessage>) =>
		({ ...base, action: "a", installationId: 1, ...extra }) as ReviewRunMessage;

	it("maps a provider-only message through the legacy table", () => {
		expect(reviewerOfMessage(m({ provider: "openai" }))).toBe("codex");
		expect(reviewerOfMessage(m({ provider: "anthropic" }))).toBe("claude");
	});
	it("prefers the reviewer field", () => {
		expect(
			reviewerOfMessage(m({ reviewer: "gemini", provider: "gemini" })),
		).toBe("gemini");
		expect(reviewerOfMessage(m({ reviewer: "codex" }))).toBe("codex");
	});
	it("is null with neither field or an unmapped provider", () => {
		expect(reviewerOfMessage(m({}))).toBeNull();
		expect(reviewerOfMessage(m({ provider: "gemini" }))).toBeNull();
	});
	it("builds a colon-free dedup id that differs per reviewer", () => {
		const a = dedupId(m({ reviewer: "claude" }));
		const b = dedupId(m({ reviewer: "gemini" }));
		expect(a).not.toContain(":");
		expect(a).not.toBe(b);
	});
});

describe("scheduleReview message body", () => {
	it("publishes both fields for claude, derived from the reviewer", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m" });
		await scheduleReview(cfg, { ...msg, provider: undefined }, 0);
		expect(at(publishJSON.mock.calls, 0)[0].body).toMatchObject({
			reviewer: "claude",
			provider: "anthropic",
		});
	});
	it("publishes provider equal to the id for a non-legacy reviewer", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m" });
		await scheduleReview(cfg, { ...msg, reviewer: "gemini" }, 0);
		expect(at(publishJSON.mock.calls, 0)[0].body).toMatchObject({
			reviewer: "gemini",
			provider: "gemini",
		});
	});
});

describe("verifyQStashSignature", () => {
	it("returns true on a valid signature", async () => {
		verify.mockResolvedValueOnce(true);
		expect(await verifyQStashSignature(cfg, "raw-body", "sig")).toBe(true);
		expect(verify).toHaveBeenCalledWith({
			body: "raw-body",
			signature: "sig",
			url: "https://example.test/api/github/review-run",
		});
	});
	it("returns false when verify throws or rejects", async () => {
		verify.mockRejectedValueOnce(new Error("bad"));
		expect(await verifyQStashSignature(cfg, "raw-body", "sig")).toBe(false);
	});
	it("returns false (fails closed) when publicUrl is unconfigured", async () => {
		const out = await verifyQStashSignature(
			{ ...cfg, publicUrl: undefined },
			"raw-body",
			"sig",
		);
		expect(out).toBe(false);
		expect(verify).not.toHaveBeenCalled();
	});
});

describe("run identity", () => {
	it("publishes the message's runId unchanged, even when the reviewer is normalised", async () => {
		publishJSON.mockResolvedValue({ messageId: "m1" });
		const { reviewer: _drop, ...legacy } = msg;
		await scheduleReview(cfg, legacy, 0);
		const body = publishJSON.mock.calls[0]?.[0].body as ReviewRunMessage;
		expect(body.runId).toBe(msg.runId);
		expect(body.reviewer).toBeDefined();
	});

	it("dedupId for the fallback handoff differs from the original", () => {
		const fallback = fallbackDedupId(msg);
		expect(fallback).not.toBe(dedupId(msg));
		expect(fallback).toBe("01JTESTRUNID0000000000000A-fallback");
		expect(fallbackDedupId({ ...msg, runId: "a:b/c" })).toMatch(
			/^[A-Za-z0-9_-]+$/,
		);
	});
});

describe("scheduleReview dedupe override", () => {
	it("publishes with the given dedupe id instead of the per-commit one", async () => {
		publishJSON.mockResolvedValueOnce({ messageId: "m2" });

		await scheduleReview(cfg, msg, 15, { dedupeId: "run1-re-9" });

		expect(publishJSON).toHaveBeenCalledWith(
			expect.objectContaining({ deduplicationId: "run1-re-9", delay: 15 }),
		);
	});
});
