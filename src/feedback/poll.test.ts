import { describe, expect, it, vi } from "vitest";
import { createFakeKv } from "./kv.fake.js";
import { runFeedbackPoll } from "./poll.js";
import { listActiveComments, recordPostedComment } from "./store.js";
import type { PostedCommentRecord } from "./types.js";

const NOW = 1_000_000;
const DAY = 24 * 60 * 60 * 1000;

function rec(over: Partial<PostedCommentRecord> = {}): PostedCommentRecord {
	return {
		commentId: 1,
		provider: "anthropic",
		reviewer: "claude",
		installationId: 5,
		owner: "o",
		repo: "r",
		pr: 7,
		headSha: "sha",
		path: "src/x.ts",
		line: 42,
		skills: ["code-reviewer.md"],
		title: "Bug",
		body: "b",
		postedAtMs: NOW,
		expiresAtMs: NOW + 14 * DAY,
		lastSeenReactions: {},
		...over,
	};
}

describe("runFeedbackPoll", () => {
	it("records new verdict events, marks polled, and prunes expired", async () => {
		const kv = createFakeKv();
		await recordPostedComment(kv, rec({ commentId: 1 }), NOW);
		await recordPostedComment(
			kv,
			rec({ commentId: 2, expiresAtMs: NOW - DAY }),
			NOW,
		);

		const octokit = {
			request: vi.fn(async () => ({
				data: [
					{
						user: { login: "maint" },
						content: "+1",
						created_at: "2026-06-10T00:00:00Z",
					},
				],
			})),
		};
		const getOctokit = vi.fn(async () => octokit);

		const result = await runFeedbackPoll({ kv, getOctokit, nowMs: NOW });

		expect(result).toEqual({ polled: 1, deferred: 0, events: 1, pruned: 1 });
		const events = kv._dump().lists.get("fb:events");
		expect(events).toHaveLength(1);
		expect(JSON.parse(events?.[0] as string)).toMatchObject({
			commentId: 1,
			verdict: "up",
			reactor: "maint",
		});
		// re-poll is idempotent: lastSeen now persisted, no new event
		const again = await runFeedbackPoll({ kv, getOctokit, nowMs: NOW });
		expect(again.events).toBe(0);
	});

	it("continues past a comment whose reaction fetch throws", async () => {
		const kv = createFakeKv();
		await recordPostedComment(kv, rec({ commentId: 1 }), NOW);
		await recordPostedComment(kv, rec({ commentId: 2 }), NOW);
		const octokit = {
			request: vi
				.fn()
				.mockRejectedValueOnce(new Error("boom"))
				.mockResolvedValue({
					data: [
						{
							user: { login: "m" },
							content: "-1",
							created_at: "2026-06-10T00:00:00Z",
						},
					],
				}),
		};
		const result = await runFeedbackPoll({
			kv,
			getOctokit: async () => octokit,
			nowMs: NOW,
		});
		expect(result.polled).toBe(2);
		expect(result.events).toBe(1); // one failed, one succeeded
		const active = await listActiveComments(kv, NOW);
		const failed = active.find((c) => c.commentId === 1);
		expect(failed?.lastSeenReactions).toEqual({}); // errored comment not advanced
	});

	it("skips a record whose reviewer is not ready and still polls the next", async () => {
		const kv = createFakeKv();
		await recordPostedComment(
			kv,
			rec({ commentId: 1, reviewer: "gemini", provider: "gemini" }),
			NOW,
		);
		await recordPostedComment(kv, rec({ commentId: 2 }), NOW);
		const octokit = {
			request: vi.fn().mockResolvedValue({
				data: [
					{
						user: { login: "m" },
						content: "+1",
						created_at: "2026-06-10T00:00:00Z",
					},
				],
			}),
		};
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const result = await runFeedbackPoll({
			kv,
			getOctokit: async (reviewer) => {
				if (reviewer === "gemini")
					throw new Error("Reviewer gemini is not ready");
				return octokit;
			},
			nowMs: NOW,
		});
		expect(result.polled).toBe(2);
		expect(result.events).toBe(1);
		expect(err).toHaveBeenCalledTimes(1);
		err.mockRestore();
	});
});

describe("runFeedbackPoll under a deadline", () => {
	const quiet = () => ({ request: vi.fn(async () => ({ data: [] })) });

	it("starts no comment after the deadline and serves the deferred ones first next run", async () => {
		const kv = createFakeKv();
		for (let id = 1; id <= 20; id++) {
			await recordPostedComment(kv, rec({ commentId: id }), NOW);
		}
		let requests = 0;
		const firstRun: number[] = [];
		const octokit = {
			request: vi.fn(async (_route: string, params: { comment_id: number }) => {
				requests++;
				firstRun.push(params.comment_id);
				return { data: [] };
			}),
		};
		const clock = vi
			.spyOn(Date, "now")
			.mockImplementation(() => (requests >= 8 ? 10_000 : 0));

		const first = await runFeedbackPoll({
			kv,
			getOctokit: async () => octokit as never,
			nowMs: NOW,
			deadlineMs: 5_000,
		});
		expect(first).toMatchObject({ polled: 8, deferred: 12 });
		clock.mockRestore();

		const secondRun: number[] = [];
		const second = {
			request: vi.fn(async (_route: string, params: { comment_id: number }) => {
				secondRun.push(params.comment_id);
				return { data: [] };
			}),
		};
		await runFeedbackPoll({
			kv,
			getOctokit: async () => second as never,
			nowMs: NOW + 1,
		});
		expect(secondRun.slice(0, 12).sort()).toEqual(
			Array.from({ length: 20 }, (_, i) => i + 1)
				.filter((id) => !firstRun.includes(id))
				.sort(),
		);
	});

	it("builds one Octokit per installation however many comments it polls", async () => {
		const kv = createFakeKv();
		for (let id = 1; id <= 12; id++) {
			await recordPostedComment(kv, rec({ commentId: id }), NOW);
		}
		const getOctokit = vi.fn(async () => quiet());
		await runFeedbackPoll({ kv, getOctokit, nowMs: NOW });
		expect(getOctokit).toHaveBeenCalledTimes(1);
	});

	it("serves records that were never polled before records polled recently", async () => {
		const kv = createFakeKv();
		await recordPostedComment(
			kv,
			rec({ commentId: 1, lastPolledAtMs: NOW - 10 }),
			NOW,
		);
		await recordPostedComment(kv, rec({ commentId: 2 }), NOW);
		const order: number[] = [];
		const octokit = {
			request: vi.fn(async (_route: string, params: { comment_id: number }) => {
				order.push(params.comment_id);
				return { data: [] };
			}),
		};
		await runFeedbackPoll({
			kv,
			getOctokit: async () => octokit as never,
			nowMs: NOW,
		});
		expect(order[0]).toBe(2);
	});
});

describe("runFeedbackPoll failures", () => {
	it("stamps a failed comment so it rotates behind unpolled ones", async () => {
		const kv = createFakeKv();
		await recordPostedComment(kv, rec({ commentId: 1 }), NOW);
		await recordPostedComment(kv, rec({ commentId: 2 }), NOW);
		vi.spyOn(console, "error").mockImplementation(() => {});
		let mints = 0;
		const getOctokit = vi.fn(async () => {
			mints++;
			if (mints === 1) throw new Error("token mint failed");
			return { request: vi.fn(async () => ({ data: [] })) } as never;
		});
		await runFeedbackPoll({ kv, getOctokit, nowMs: NOW });
		const stamped = (await listActiveComments(kv, NOW)).map(
			(r) => r.lastPolledAtMs,
		);
		expect(stamped).toEqual([NOW, NOW]);
	});

	it("gives up on a comment whose request hangs", async () => {
		vi.useFakeTimers();
		try {
			const kv = createFakeKv();
			await recordPostedComment(kv, rec({ commentId: 1 }), NOW);
			vi.spyOn(console, "error").mockImplementation(() => {});
			const hang = { request: () => new Promise(() => {}) };
			const run = runFeedbackPoll({
				kv,
				getOctokit: async () => hang as never,
				nowMs: NOW,
			});
			await vi.advanceTimersByTimeAsync(9_000);
			await expect(run).resolves.toMatchObject({ polled: 1 });
		} finally {
			vi.useRealTimers();
		}
	});

	it("lets a timed-out comment finish late without appending events or overwriting the failure stamp", async () => {
		vi.useFakeTimers();
		try {
			const kv = createFakeKv();
			await recordPostedComment(kv, rec({ commentId: 1 }), NOW);
			vi.spyOn(console, "error").mockImplementation(() => {});
			let release: (value: { data: unknown[] }) => void = () => {};
			const slow = {
				request: () =>
					new Promise<{ data: unknown[] }>((resolve) => {
						release = resolve;
					}),
			};
			const run = runFeedbackPoll({
				kv,
				getOctokit: async () => slow as never,
				nowMs: NOW,
			});
			await vi.advanceTimersByTimeAsync(9_000);
			await run;
			release({
				data: [
					{
						user: { login: "maint" },
						content: "+1",
						created_at: "2026-06-10T00:00:00Z",
					},
				],
			});
			await vi.advanceTimersByTimeAsync(10);
			expect(kv._dump().lists.get("fb:events") ?? []).toHaveLength(0);
		} finally {
			vi.useRealTimers();
		}
	});
});
