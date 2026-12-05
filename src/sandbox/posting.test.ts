import { describe, expect, it } from "vitest";
import {
	LOOKUP_POLL_MS,
	LOOKUP_WINDOW_MS,
	POST_TIMEOUT_MS,
	type PostDeps,
	type PostEvent,
	PostingError,
	postWithState,
	RESCAN_DELAY_MS,
	runMarker,
	type StoredSubmission,
	scanForDuplicates,
	storeSubmission,
} from "./posting.js";
import { createMemoryRunStore } from "./run-store.fake.js";
import type { RunStore } from "./run-store.js";

const RUN = "run-1";
const T0 = 1_000_000;

const submission = (): StoredSubmission => ({
	owner: "o",
	repo: "r",
	pullNumber: 7,
	headSha: "abc",
	event: "COMMENT",
	body: `${runMarker(RUN)}\nbody`,
	comments: [{ path: "a.ts", body: "x", line: 3, side: "RIGHT" }],
	checkRun: { name: "bot" },
	metadata: { round: 1 },
});

interface Outcome {
	land: boolean;
	error?: unknown;
}

function fakeGithub(
	script: (call: number) => Outcome = () => ({ land: true }),
) {
	const reviews: { id: number }[] = [];
	const created: StoredSubmission[] = [];
	const events: PostEvent[] = [];
	const rescans: number[] = [];
	let calls = 0;
	let nextId = 100;
	const deps: PostDeps = {
		clock: () => T0,
		emit: (event) => events.push(event),
		scheduleRescan: (_runId, at) => {
			rescans.push(at);
		},
		listReviewsWithMarker: async () => [...reviews],
		createReview: async (sub) => {
			calls += 1;
			created.push(sub);
			const outcome = script(calls);
			const id = nextId++;
			if (outcome.land) reviews.push({ id });
			if (outcome.error) throw outcome.error;
			return { id };
		},
	};
	return {
		deps,
		created,
		events,
		rescans,
		calls: () => calls,
		land: () => reviews.push({ id: nextId++ }),
	};
}

async function setup(store: RunStore = createMemoryRunStore()) {
	const lease = await store.acquireLease(RUN, "w", 600_000);
	if (!lease) throw new Error("lease expected");
	await store.put(RUN, { state: "collected", updatedAt: T0 }, lease);
	await storeSubmission(store, lease, RUN, submission(), T0);
	return { store, lease };
}

function crashingStore(failOn: "posting" | "posted") {
	const inner = createMemoryRunStore();
	const flag = { armed: false };
	const store: RunStore = {
		...inner,
		put: async (runId, record, lease) => {
			if (flag.armed && record.state === failOn) throw new Error("crash");
			return inner.put(runId, record, lease);
		},
	};
	return { store, flag };
}

const timeout = Object.assign(new Error("timeout"), { name: "TimeoutError" });
const ambiguous: Outcome = { land: false, error: timeout };

describe("postWithState", () => {
	it("posts the stored payload once", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup();
		const result = await postWithState(gh.deps, store, lease, RUN, T0);
		expect(result).toEqual({ status: "posted", reviewId: 100 });
		expect(gh.created).toEqual([submission()]);
		expect((await store.get(RUN))?.state).toBe("posted");
		expect((await store.get(RUN))?.postedReviewId).toBe(100);
		expect(await postWithState(gh.deps, store, lease, RUN, T0 + 1)).toEqual(
			result,
		);
		expect(gh.calls()).toBe(1);
	});

	it("sends the POST under the 30s client timeout", async () => {
		let seen = 0;
		const gh = fakeGithub();
		const create = gh.deps.createReview;
		gh.deps.createReview = (sub, options) => {
			seen = options.timeoutMs;
			return create(sub, options);
		};
		const { store, lease } = await setup();
		await postWithState(gh.deps, store, lease, RUN, T0);
		expect(seen).toBe(POST_TIMEOUT_MS);
	});

	it("a retry that finds a marked review records posted without posting", async () => {
		const gh = fakeGithub();
		gh.land();
		const { store, lease } = await setup();
		const result = await postWithState(gh.deps, store, lease, RUN, T0);
		expect(result).toEqual({ status: "posted", reviewId: 100 });
		expect(gh.calls()).toBe(0);
		expect(gh.events).toContainEqual({
			type: "review_found_by_marker",
			runId: RUN,
			reviewId: 100,
		});
	});

	it("an ambiguous timeout records posting_unknown and returns pending, and re-entry before the deadline only looks", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup();
		const first = await postWithState(gh.deps, store, lease, RUN, T0);
		expect(first).toEqual({
			status: "pending",
			retryAtMs: T0 + LOOKUP_POLL_MS,
			reason: "lookup_window",
		});
		const record = await store.get(RUN);
		expect(record?.state).toBe("posting_unknown");
		expect(record?.lookupDeadline).toBe(T0 + LOOKUP_WINDOW_MS);

		const again = await postWithState(
			gh.deps,
			store,
			lease,
			RUN,
			T0 + LOOKUP_POLL_MS,
		);
		expect(again.status).toBe("pending");
		expect(gh.calls()).toBe(1);
		expect((await store.get(RUN))?.lookupDeadline).toBe(T0 + LOOKUP_WINDOW_MS);
	});

	it("caps the next poll at the lookup deadline", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup();
		await postWithState(gh.deps, store, lease, RUN, T0);
		const late = T0 + LOOKUP_WINDOW_MS - 5_000;
		expect(await postWithState(gh.deps, store, lease, RUN, late)).toEqual({
			status: "pending",
			retryAtMs: T0 + LOOKUP_WINDOW_MS,
			reason: "lookup_window",
		});
	});

	it("a marked review appearing during the window ends it with posted and no POST", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup();
		await postWithState(gh.deps, store, lease, RUN, T0);
		gh.land();
		const result = await postWithState(
			gh.deps,
			store,
			lease,
			RUN,
			T0 + LOOKUP_POLL_MS,
		);
		expect(result.status).toBe("posted");
		expect(gh.calls()).toBe(1);
		expect((await store.get(RUN))?.state).toBe("posted");
	});

	it("after the deadline with no marked review it posts the stored payload once", async () => {
		const gh = fakeGithub((call) => (call === 1 ? ambiguous : { land: true }));
		const { store, lease } = await setup();
		await postWithState(gh.deps, store, lease, RUN, T0);
		const result = await postWithState(
			gh.deps,
			store,
			lease,
			RUN,
			T0 + LOOKUP_WINDOW_MS,
		);
		expect(result.status).toBe("posted");
		expect(gh.calls()).toBe(2);
		expect(gh.created[1]).toEqual(gh.created[0]);
		await postWithState(gh.deps, store, lease, RUN, T0 + LOOKUP_WINDOW_MS + 1);
		expect(gh.calls()).toBe(2);
	});

	it("a stale posting state is treated as ambiguous", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup();
		const record = await store.get(RUN);
		if (!record) throw new Error("record expected");
		await store.put(RUN, { ...record, state: "posting" }, lease);
		const result = await postWithState(gh.deps, store, lease, RUN, T0 + 5);
		expect(result.status).toBe("pending");
		expect(gh.calls()).toBe(0);
		const after = await store.get(RUN);
		expect(after?.state).toBe("posting_unknown");
		expect(after?.lookupDeadline).toBe(T0 + 5 + LOOKUP_WINDOW_MS);
	});

	it("a lost POST response is found by marker and not reposted", async () => {
		const gh = fakeGithub(() => ({
			land: true,
			error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
		}));
		const { store, lease } = await setup();
		const first = await postWithState(gh.deps, store, lease, RUN, T0);
		expect(first.status).toBe("pending");
		const second = await postWithState(
			gh.deps,
			store,
			lease,
			RUN,
			T0 + LOOKUP_POLL_MS,
		);
		expect(second).toEqual({ status: "posted", reviewId: 100 });
		expect(gh.calls()).toBe(1);
	});

	it("treats a 5xx as ambiguous", async () => {
		const gh = fakeGithub(() => ({
			land: false,
			error: Object.assign(new Error("bad gateway"), { status: 502 }),
		}));
		const { store, lease } = await setup();
		expect((await postWithState(gh.deps, store, lease, RUN, T0)).status).toBe(
			"pending",
		);
	});

	it("a first POST that completes after the window yields exactly one duplicate_review and no further post", async () => {
		const gh = fakeGithub((call) => (call === 1 ? ambiguous : { land: true }));
		const { store, lease } = await setup();
		await postWithState(gh.deps, store, lease, RUN, T0);
		await postWithState(gh.deps, store, lease, RUN, T0 + LOOKUP_WINDOW_MS);
		expect(gh.events.filter((e) => e.type === "duplicate_review")).toEqual([]);
		gh.land();
		await scanForDuplicates(gh.deps, RUN, "abc");
		expect(gh.events.filter((e) => e.type === "duplicate_review")).toHaveLength(
			1,
		);
		expect(gh.calls()).toBe(2);
	});

	it("schedules the duplicate re-scan 15 minutes after a successful POST", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup();
		await postWithState(gh.deps, store, lease, RUN, T0);
		expect(gh.rescans).toEqual([T0 + RESCAN_DELAY_MS]);
	});

	it("a stale lease cannot move the state", async () => {
		const gh = fakeGithub();
		const { store, lease: stale } = await setup();
		await store.releaseLease(stale);
		const live = await store.acquireLease(RUN, "other", 600_000);
		if (!live) throw new Error("lease expected");
		await expect(postWithState(gh.deps, store, stale, RUN, T0)).rejects.toThrow(
			/lease lost/,
		);
		expect((await store.get(RUN))?.state).toBe("collected");
	});

	it("a definitive 422 is terminal and never retried", async () => {
		const gh = fakeGithub(() => ({
			land: false,
			error: Object.assign(new Error("Unprocessable"), { status: 422 }),
		}));
		const { store, lease } = await setup();
		await expect(
			postWithState(gh.deps, store, lease, RUN, T0),
		).rejects.toBeInstanceOf(PostingError);
		expect((await store.get(RUN))?.state).toBe("failed");
		await expect(
			postWithState(gh.deps, store, lease, RUN, T0 + LOOKUP_WINDOW_MS * 2),
		).rejects.toMatchObject({ kind: "bad_state" });
		expect(gh.calls()).toBe(1);
	});

	it("the stored submission is byte-identical across re-entries", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup();
		const before = JSON.stringify((await store.get(RUN))?.submission);
		await postWithState(gh.deps, store, lease, RUN, T0);
		await postWithState(gh.deps, store, lease, RUN, T0 + LOOKUP_POLL_MS);
		await postWithState(gh.deps, store, lease, RUN, T0 + LOOKUP_WINDOW_MS);
		expect(JSON.stringify((await store.get(RUN))?.submission)).toBe(before);
		for (const sent of gh.created) expect(JSON.stringify(sent)).toBe(before);
	});

	it("storeSubmission keeps the first stored copy and requires the run marker", async () => {
		const { store, lease } = await setup();
		await storeSubmission(
			store,
			lease,
			RUN,
			{ ...submission(), body: `${runMarker(RUN)} changed` },
			T0 + 1,
		);
		expect((await store.get(RUN))?.submission).toEqual(submission());
		await expect(
			storeSubmission(
				store,
				lease,
				RUN,
				{ ...submission(), body: "no marker" },
				T0,
			),
		).rejects.toBeInstanceOf(PostingError);
	});

	it("recovers when the process dies between persisting the submission and entering posting", async () => {
		const { store, flag } = crashingStore("posting");
		const { lease } = await setup(store);
		const gh = fakeGithub();
		flag.armed = true;
		await expect(postWithState(gh.deps, store, lease, RUN, T0)).rejects.toThrow(
			"crash",
		);
		expect(gh.calls()).toBe(0);
		flag.armed = false;
		const result = await postWithState(gh.deps, store, lease, RUN, T0 + 1);
		expect(result.status).toBe("posted");
		expect(gh.calls()).toBe(1);
	});

	it("recovers when the process dies between POST acceptance and the state write", async () => {
		const { store, flag } = crashingStore("posted");
		const { lease } = await setup(store);
		const gh = fakeGithub();
		flag.armed = true;
		await expect(postWithState(gh.deps, store, lease, RUN, T0)).rejects.toThrow(
			"crash",
		);
		expect((await store.get(RUN))?.state).toBe("posting");
		flag.armed = false;
		const result = await postWithState(gh.deps, store, lease, RUN, T0 + 1);
		expect(result.status).toBe("posted");
		expect(gh.calls()).toBe(1);
	});
});
