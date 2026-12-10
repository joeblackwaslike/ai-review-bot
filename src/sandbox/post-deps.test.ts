import { describe, expect, it, vi } from "vitest";
import { createPostDeps, MAX_LOOKUP_PAGES } from "./post-deps.js";
import type { StoredSubmission } from "./posting.js";

const SHA = "a".repeat(40);
const MARKER = "<!-- ai-review:run=r1 -->";

const submission: StoredSubmission = {
	owner: "o",
	repo: "r",
	pullNumber: 4,
	headSha: SHA,
	event: "COMMENT",
	body: `hello ${MARKER}`,
	comments: [{ path: "a.ts", body: "b", line: 3, side: "RIGHT" }],
	checkRun: null,
	metadata: {},
};

interface Call {
	route: string;
	params: Record<string, unknown>;
}

function harness(
	respond: (call: Call) => Promise<{ data: unknown }> | { data: unknown },
	appSlug?: string,
) {
	const calls: Call[] = [];
	const octokit = {
		request: vi.fn(async (route: string, params: Record<string, unknown>) => {
			const call = { route, params };
			calls.push(call);
			return respond(call) as Promise<{ data: never }>;
		}),
	};
	const deps = createPostDeps({
		octokit,
		owner: "o",
		repo: "r",
		pullNumber: 4,
		appSlug,
		scheduleRescan: async () => undefined,
		emit: () => undefined,
	});
	return { calls, deps };
}

const review = (
	id: number,
	body: string,
	commit = SHA,
	login = "bot[bot]",
) => ({
	id,
	body,
	commit_id: commit,
	user: { login },
});

describe("listReviewsWithMarker", () => {
	it("pages to the end and returns every marked review on the head", async () => {
		const full = Array.from({ length: 100 }, (_, i) => review(i + 1, "x"));
		const { deps, calls } = harness(({ params }) => ({
			data:
				params.page === 1
					? full
					: [review(500, `y ${MARKER}`), review(501, MARKER, "b".repeat(40))],
		}));

		const found = await deps.listReviewsWithMarker(SHA, MARKER);

		expect(found).toEqual([{ id: 500 }]);
		expect(calls.map((c) => c.params.page)).toEqual([1, 2]);
	});

	it("returns an empty list only after checking a short final page", async () => {
		const { deps } = harness(() => ({ data: [review(1, "x")] }));
		await expect(deps.listReviewsWithMarker(SHA, MARKER)).resolves.toEqual([]);
	});

	it("ignores a marked review from another author when the app slug is known", async () => {
		const { deps } = harness(
			() => ({
				data: [
					review(1, MARKER, SHA, "mallory"),
					review(2, MARKER, SHA, "Bot[bot]"),
				],
			}),
			"bot",
		);
		await expect(deps.listReviewsWithMarker(SHA, MARKER)).resolves.toEqual([
			{ id: 2 },
		]);
	});

	it("throws when a page request fails", async () => {
		const { deps } = harness(() => Promise.reject(new Error("503")));
		await expect(deps.listReviewsWithMarker(SHA, MARKER)).rejects.toThrow();
	});

	it("throws when a page is not a list", async () => {
		const { deps } = harness(() => ({ data: { message: "nope" } }));
		await expect(deps.listReviewsWithMarker(SHA, MARKER)).rejects.toThrow(
			/not a list/,
		);
	});

	it("throws instead of answering when the page cap is reached", async () => {
		const full = Array.from({ length: 100 }, (_, i) => review(i + 1, "x"));
		const { deps, calls } = harness(() => ({ data: full }));

		await expect(deps.listReviewsWithMarker(SHA, MARKER)).rejects.toThrow(
			/page cap/,
		);
		expect(calls).toHaveLength(MAX_LOOKUP_PAGES);
	});
});

describe("createReview", () => {
	it("sends the stored bytes once with the abort signal and no retry", async () => {
		const { deps, calls } = harness(() => Promise.reject(new Error("boom")));
		const signal = AbortSignal.timeout(1000);

		await expect(deps.createReview(submission, { signal })).rejects.toThrow(
			"boom",
		);

		expect(calls).toHaveLength(1);
		const { params, route } = calls[0] as Call;
		expect(route).toBe(
			"POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
		);
		expect(params).toMatchObject({
			commit_id: SHA,
			event: "COMMENT",
			body: submission.body,
			comments: submission.comments,
			request: { signal, retries: 0 },
		});
	});

	it("returns the created review id", async () => {
		const { deps } = harness(() => ({ data: { id: 77 } }));
		await expect(
			deps.createReview(submission, { signal: AbortSignal.timeout(1000) }),
		).resolves.toEqual({ id: 77 });
	});
});

describe("createReview through a real retrying Octokit", () => {
	it("posts exactly once when GitHub answers 502", async () => {
		const { Octokit } = await import("octokit");
		const fetch = vi.fn(
			async () =>
				new Response(JSON.stringify({ message: "bad gateway" }), {
					status: 502,
					headers: { "content-type": "application/json" },
				}),
		);
		const octokit = new Octokit({ request: { fetch } });
		const deps = createPostDeps({
			octokit: octokit as never,
			owner: "o",
			repo: "r",
			pullNumber: 4,
			scheduleRescan: async () => undefined,
		});

		await expect(
			deps.createReview(submission, { signal: AbortSignal.timeout(5000) }),
		).rejects.toMatchObject({ status: 502 });

		expect(fetch).toHaveBeenCalledTimes(1);
	});
});

describe("listReviewsWithMarker edge cases", () => {
	it("returns an empty list when a full page is followed by an empty one", async () => {
		const full = Array.from({ length: 100 }, (_, i) => review(i + 1, "x"));
		const { deps } = harness(({ params }) => ({
			data: params.page === 1 ? full : [],
		}));
		await expect(deps.listReviewsWithMarker(SHA, MARKER)).resolves.toEqual([]);
	});

	it("skips a null body and a missing commit id", async () => {
		const { deps } = harness(() => ({
			data: [
				{ id: 1, body: null, commit_id: SHA },
				{ id: 2, body: MARKER },
			],
		}));
		await expect(deps.listReviewsWithMarker(SHA, MARKER)).resolves.toEqual([]);
	});
});

describe("createReview with an aborted signal", () => {
	it("fails and never reaches GitHub with a live request", async () => {
		const { Octokit } = await import("octokit");
		const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
			if (init?.signal?.aborted)
				throw Object.assign(new Error("aborted"), { name: "AbortError" });
			return new Response(JSON.stringify({ id: 1 }), {
				status: 200,
				headers: { "content-type": "application/json" },
			});
		});
		const deps = createPostDeps({
			octokit: new Octokit({ request: { fetch } }) as never,
			owner: "o",
			repo: "r",
			pullNumber: 4,
			scheduleRescan: async () => undefined,
		});
		const controller = new AbortController();
		controller.abort();

		await expect(
			deps.createReview(submission, { signal: controller.signal }),
		).rejects.toThrow();

		expect(
			fetch.mock.calls.filter(([, init]) => init?.signal?.aborted === false),
		).toEqual([]);
	});
});
