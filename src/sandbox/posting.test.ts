import { describe, expect, it, vi } from "vitest";
import { createFakeKv } from "../feedback/kv.fake.js";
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
import {
	CorruptRunRecordError,
	createKvRunStore,
	type Lease,
	type RunRecord,
	type RunStore,
} from "./run-store.js";

const RUN = "run-1";
const T0 = 1_000_000;
const MARKER = runMarker(RUN);

const submission = (): StoredSubmission => ({
	owner: "o",
	repo: "r",
	pullNumber: 7,
	headSha: "abc",
	event: "COMMENT",
	body: `${MARKER}\nbody`,
	comments: [{ path: "a.ts", body: "x", line: 3, side: "RIGHT" }],
	checkRun: { name: "bot" },
	metadata: { round: 1 },
});

interface Outcome {
	land: boolean;
	error?: unknown;
	result?: unknown;
	advanceMs?: number;
}

interface StoredReview {
	id: number;
	headSha: string;
	body: string;
}

function fakeGithub(
	script: (call: number) => Outcome = () => ({ land: true }),
) {
	const reviews: StoredReview[] = [
		{ id: 1, headSha: "abc", body: runMarker("other-run") },
		{ id: 2, headSha: "zzz", body: MARKER },
	];
	const created: StoredSubmission[] = [];
	const options: { signal?: AbortSignal }[] = [];
	const lookups: [string, string][] = [];
	const events: PostEvent[] = [];
	const rescans: [string, number][] = [];
	const clock = { now: T0 };
	const state = {
		calls: 0,
		nextId: 100,
		failLookupAt: null as number | null,
		failAllLookups: false,
		rescanFails: false,
		emit: null as null | ((event: PostEvent) => void | Promise<void>),
	};
	const deps: PostDeps = {
		clock: () => clock.now,
		emit: (event) => {
			events.push(event);
			return state.emit?.(event);
		},
		scheduleRescan: (runId, at) => {
			if (state.rescanFails)
				throw Object.assign(new Error("qstash down secret"), { status: 503 });
			rescans.push([runId, at]);
		},
		listReviewsWithMarker: async (headSha, marker) => {
			lookups.push([headSha, marker]);
			if (state.failAllLookups || state.failLookupAt === lookups.length)
				throw Object.assign(new Error("lookup inconclusive"), {
					code: "EBUSY",
				});
			return reviews
				.filter((r) => r.headSha === headSha && r.body.includes(marker))
				.map((r) => ({ id: r.id }));
		},
		createReview: async (sub, opts) => {
			state.calls += 1;
			created.push(sub);
			options.push(opts);
			const outcome = script(state.calls);
			const id = state.nextId++;
			if (outcome.land)
				reviews.push({ id, headSha: sub.headSha, body: sub.body });
			if (outcome.advanceMs) clock.now += outcome.advanceMs;
			if (outcome.error) throw outcome.error;
			return (outcome.result ?? { id }) as { id: number };
		},
	};
	return {
		deps,
		created,
		options,
		lookups,
		events,
		rescans,
		clock,
		state,
		calls: () => state.calls,
		land: () => {
			const id = state.nextId++;
			reviews.push({ id, headSha: "abc", body: MARKER });
			return id;
		},
	};
}

type Gh = ReturnType<typeof fakeGithub>;

async function setup(gh: Gh, store: RunStore = createMemoryRunStore()) {
	const lease = await store.acquireLease(RUN, "w", 600_000);
	if (!lease) throw new Error("lease expected");
	await store.put(RUN, { state: "collected", updatedAt: T0 }, lease);
	await storeSubmission(gh.deps, store, lease, RUN, submission());
	return { store, lease };
}

const step = (gh: Gh, store: RunStore, lease: Lease, atMs: number) => {
	gh.clock.now = atMs;
	return postWithState(gh.deps, store, lease, RUN);
};

interface Crash {
	state: RunRecord["state"];
	nth: number;
	when: "before" | "after";
}

function crashingStore(crash: Crash) {
	const inner = createMemoryRunStore();
	const flag = { armed: false };
	let seen = 0;
	const store: RunStore = {
		...inner,
		put: async (runId, record, lease) => {
			const hit = flag.armed && record.state === crash.state;
			if (hit) seen += 1;
			const crashNow = hit && seen === crash.nth;
			if (crashNow && crash.when === "before") throw new Error("crash");
			await inner.put(runId, record, lease);
			if (crashNow) throw new Error("crash");
		},
	};
	return { store, flag };
}

const timeout = Object.assign(new Error("timeout"), { name: "TimeoutError" });
const ambiguous: Outcome = { land: false, error: timeout };
const withStatus = (status: unknown, extra: object = {}) =>
	Object.assign(new Error("github said no"), { status, ...extra });
const rateHeaders = { response: { headers: { "retry-after": "60" } } };

describe("posting constants", () => {
	it("pins the spec numbers", () => {
		expect(POST_TIMEOUT_MS).toBe(30_000);
		expect(LOOKUP_WINDOW_MS).toBe(600_000);
		expect(LOOKUP_POLL_MS).toBe(15_000);
		expect(RESCAN_DELAY_MS).toBe(900_000);
		expect(MARKER).toBe("<!-- ai-review:run=run-1 -->");
	});
});

describe("postWithState", () => {
	it("posts the stored payload once under a 30s abort signal", async () => {
		const spy = vi.spyOn(AbortSignal, "timeout");
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		const result = await step(gh, store, lease, T0);
		expect(result).toEqual({ status: "posted", reviewId: 100 });
		expect(gh.created).toEqual([submission()]);
		expect(spy).toHaveBeenCalledTimes(1);
		expect(spy).toHaveBeenCalledWith(30_000);
		const created = spy.mock.results[0]?.value;
		spy.mockRestore();
		expect(created).toBeInstanceOf(AbortSignal);
		expect(gh.options[0]?.signal).toBe(created);
		const record = await store.get(RUN);
		expect(record?.state).toBe("posted");
		expect(record?.postedReviewId).toBe(100);
		expect(await step(gh, store, lease, T0 + 1)).toEqual(result);
		expect(gh.calls()).toBe(1);
	});

	it("looks up the run marker on this head SHA and ignores foreign markers and other SHAs", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		expect(gh.lookups[0]).toEqual(["abc", MARKER]);
		for (const lookup of gh.lookups) expect(lookup).toEqual(["abc", MARKER]);
		expect(gh.calls()).toBe(1);
	});

	it("a retry that finds a marked review records posted without posting", async () => {
		const gh = fakeGithub();
		const id = gh.land();
		const { store, lease } = await setup(gh);
		const result = await step(gh, store, lease, T0);
		expect(result).toEqual({ status: "posted", reviewId: id });
		expect(gh.calls()).toBe(0);
		expect(gh.events).toContainEqual({
			type: "review_found_by_marker",
			runId: RUN,
			reviewId: id,
		});
	});

	it("an ambiguous timeout records posting_unknown with the full event sequence, and re-entry before the deadline only looks", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		const first = await step(gh, store, lease, T0);
		expect(first).toEqual({
			status: "pending",
			retryAtMs: T0 + 15_000,
			reason: "lookup_window",
		});
		expect(gh.events).toEqual([
			{ type: "review_post_attempt", runId: RUN },
			{
				type: "review_post_ambiguous",
				runId: RUN,
				lookupDeadline: T0 + 600_000,
			},
		]);
		const record = await store.get(RUN);
		expect(record?.state).toBe("posting_unknown");
		expect(record?.lookupDeadline).toBe(T0 + 600_000);

		const again = await step(gh, store, lease, T0 + 15_000);
		expect(again.status).toBe("pending");
		expect(gh.calls()).toBe(1);
		expect((await store.get(RUN))?.lookupDeadline).toBe(T0 + 600_000);
	});

	it("stamps the window and updatedAt from the clock read after the POST resolves", async () => {
		const gh = fakeGithub(() => ({ ...ambiguous, advanceMs: 20_000 }));
		const { store, lease } = await setup(gh);
		const result = await step(gh, store, lease, T0);
		expect(result).toMatchObject({ retryAtMs: T0 + 20_000 + 15_000 });
		const record = await store.get(RUN);
		expect(record?.lookupDeadline).toBe(T0 + 20_000 + 600_000);
		expect(record?.updatedAt).toBe(T0 + 20_000);
	});

	it("caps the next poll at the lookup deadline", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		expect(await step(gh, store, lease, T0 + 600_000 - 5_000)).toEqual({
			status: "pending",
			retryAtMs: T0 + 600_000,
			reason: "lookup_window",
		});
	});

	it("a marked review appearing during the window ends it with posted and no POST", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		const id = gh.land();
		expect(await step(gh, store, lease, T0 + 15_000)).toEqual({
			status: "posted",
			reviewId: id,
		});
		expect(gh.calls()).toBe(1);
		expect((await store.get(RUN))?.state).toBe("posted");
	});

	it("the final lookup at the deadline still finds a late review and does not post", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		const id = gh.land();
		const result = await step(gh, store, lease, T0 + 600_000);
		expect(result).toEqual({ status: "posted", reviewId: id });
		expect(gh.calls()).toBe(1);
		expect(gh.events).toContainEqual({
			type: "review_found_by_marker",
			runId: RUN,
			reviewId: id,
		});
	});

	it("after the deadline with no marked review it posts the stored payload once more", async () => {
		const gh = fakeGithub((call) => (call === 1 ? ambiguous : { land: true }));
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		const result = await step(gh, store, lease, T0 + 600_000);
		expect(result.status).toBe("posted");
		expect(gh.calls()).toBe(2);
		expect(gh.created[1]).toEqual(gh.created[0]);
		await step(gh, store, lease, T0 + 600_001);
		expect(gh.calls()).toBe(2);
	});

	it("a second ambiguous outcome opens another window and ends unresolved only after it closes with no marked review", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		const second = await step(gh, store, lease, T0 + 600_000);
		expect(second).toEqual({
			status: "pending",
			retryAtMs: T0 + 600_000 + 15_000,
			reason: "lookup_window",
		});
		expect((await store.get(RUN))?.state).toBe("posting_unknown");
		expect(await step(gh, store, lease, T0 + 600_000 + 15_000)).toMatchObject({
			status: "pending",
		});
		const last = await step(gh, store, lease, T0 + 1_200_000);
		expect(last).toEqual({ status: "unresolved" });
		expect((await store.get(RUN))?.state).toBe("unresolved");
		expect(gh.events).toContainEqual({
			type: "review_post_unresolved",
			runId: RUN,
		});
		for (const at of [1, 600_000, 5_000_000])
			expect(await step(gh, store, lease, T0 + 1_200_000 + at)).toEqual({
				status: "unresolved",
			});
		expect(gh.calls()).toBe(2);
		expect(
			gh.events.filter((e) => e.type === "review_post_unresolved"),
		).toHaveLength(1);
	});

	it("a second POST that landed late is recorded as posted during its window", async () => {
		const gh = fakeGithub((call) =>
			call === 1 ? ambiguous : { land: true, error: timeout },
		);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		expect((await step(gh, store, lease, T0 + 600_000)).status).toBe("pending");
		expect(await step(gh, store, lease, T0 + 600_000 + 15_000)).toEqual({
			status: "posted",
			reviewId: 101,
		});
		expect(gh.calls()).toBe(2);
		expect((await store.get(RUN))?.state).toBe("posted");
	});

	it("an unresolved run re-checks the marker and records posted when the review shows up later", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 600_000);
		await step(gh, store, lease, T0 + 1_200_000);
		expect((await store.get(RUN))?.state).toBe("unresolved");
		const id = gh.land();
		expect(await step(gh, store, lease, T0 + 1_300_000)).toEqual({
			status: "posted",
			reviewId: id,
		});
		expect(gh.rescans).toEqual([
			[RUN, T0 + 900_000],
			[RUN, T0 + 600_000 + 900_000],
		]);
		expect((await store.get(RUN))?.state).toBe("posted");
		expect(gh.calls()).toBe(2);
	});

	it("still records posted when scheduling the re-scan fails, and says so", async () => {
		const gh = fakeGithub();
		gh.state.rescanFails = true;
		const { store, lease } = await setup(gh);
		expect(await step(gh, store, lease, T0)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect(gh.events).toContainEqual({
			type: "rescan_schedule_failed",
			runId: RUN,
			errorName: "Error",
			errorStatus: 503,
		});
		expect(JSON.stringify(gh.events)).not.toContain("secret");
		expect((await store.get(RUN))?.state).toBe("posted");
		expect((await store.get(RUN))?.rescanScheduledFor).toBeUndefined();
	});

	it("retries a failed re-scan scheduling on the next re-entry and then stops", async () => {
		const gh = fakeGithub();
		gh.state.rescanFails = true;
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		expect(gh.rescans).toEqual([]);
		gh.state.rescanFails = false;
		expect(await step(gh, store, lease, T0 + 5_000)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect(gh.rescans).toEqual([[RUN, T0 + 5_000 + 900_000]]);
		expect((await store.get(RUN))?.rescanScheduledFor).toBe(1);
		await step(gh, store, lease, T0 + 10_000);
		expect(gh.rescans).toHaveLength(1);
	});

	it("keeps retrying the re-scan while scheduling keeps failing", async () => {
		const gh = fakeGithub();
		gh.state.rescanFails = true;
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 1);
		expect(
			gh.events.filter((e) => e.type === "rescan_schedule_failed"),
		).toHaveLength(3);
		expect((await store.get(RUN))?.rescanScheduledFor).toBeUndefined();
	});

	it("binds both errors when the lookup after a definitive rejection throws, and opens a window without claiming the POST was ambiguous", async () => {
		const gh = fakeGithub(() => ({ land: false, error: withStatus(422) }));
		gh.state.failLookupAt = 2;
		const { store, lease } = await setup(gh);
		const result = await step(gh, store, lease, T0);
		expect(result.status).toBe("pending");
		expect(gh.events).toEqual([
			{ type: "review_post_attempt", runId: RUN },
			{
				type: "review_post_lookup_failed",
				runId: RUN,
				postStatus: 422,
				postErrorName: "Error",
				lookupErrorName: "Error",
			},
		]);
		const record = await store.get(RUN);
		expect(record?.state).toBe("posting_unknown");
		expect(record?.rejectedStatus).toBe(422);
		expect(gh.calls()).toBe(1);
	});

	it("fails instead of reposting a payload GitHub already refused when the window closes empty", async () => {
		const error = withStatus(422);
		const gh = fakeGithub(() => ({ land: false, error }));
		gh.state.failLookupAt = 2;
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		expect((await step(gh, store, lease, T0 + 15_000)).status).toBe("pending");
		const failure = await step(gh, store, lease, T0 + 600_000).catch(
			(e: unknown) => e,
		);
		expect(failure).toBeInstanceOf(PostingError);
		expect(failure).toMatchObject({ kind: "rejected" });
		expect((failure as PostingError).cause).toMatchObject({ status: 422 });
		expect((await store.get(RUN))?.state).toBe("failed");
		expect(gh.calls()).toBe(1);
		expect(await step(gh, store, lease, T0 + 700_000)).toEqual({
			status: "failed",
		});
	});

	it("records posted when the refused payload turns out to have landed during the window", async () => {
		const gh = fakeGithub(() => ({ land: false, error: withStatus(422) }));
		gh.state.failLookupAt = 2;
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		const id = gh.land();
		expect(await step(gh, store, lease, T0 + 15_000)).toEqual({
			status: "posted",
			reviewId: id,
		});
		expect(gh.calls()).toBe(1);
	});

	it("keeps the normal ambiguous path, with a second POST allowed, for a rate-limited 403", async () => {
		const gh = fakeGithub((call) =>
			call === 1
				? { land: false, error: withStatus(403, rateHeaders) }
				: { land: true },
		);
		gh.state.failLookupAt = null;
		const { store, lease } = await setup(gh);
		expect((await step(gh, store, lease, T0)).status).toBe("pending");
		expect(gh.events.map((e) => e.type)).toEqual([
			"review_post_attempt",
			"review_post_ambiguous",
		]);
		expect((await store.get(RUN))?.rejectedStatus).toBeUndefined();
		expect((await step(gh, store, lease, T0 + 600_000)).status).toBe("posted");
		expect(gh.calls()).toBe(2);
	});

	it("a stale posting state is treated as ambiguous", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		const record = await store.get(RUN);
		if (!record) throw new Error("record expected");
		await store.put(RUN, { ...record, state: "posting", attempts: 1 }, lease);
		const result = await step(gh, store, lease, T0 + 5);
		expect(result).toEqual({
			status: "pending",
			retryAtMs: T0 + 5 + 15_000,
			reason: "lookup_window",
		});
		expect(gh.calls()).toBe(0);
		expect(gh.events).toEqual([
			{
				type: "review_post_ambiguous",
				runId: RUN,
				lookupDeadline: T0 + 5 + 600_000,
			},
		]);
		const after = await store.get(RUN);
		expect(after?.state).toBe("posting_unknown");
		expect(after?.lookupDeadline).toBe(T0 + 5 + 600_000);
	});

	it("a lost POST response is found by marker and not reposted", async () => {
		const gh = fakeGithub(() => ({
			land: true,
			error: Object.assign(new Error("socket hang up"), { code: "ECONNRESET" }),
		}));
		const { store, lease } = await setup(gh);
		expect((await step(gh, store, lease, T0)).status).toBe("pending");
		expect(await step(gh, store, lease, T0 + 15_000)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect(gh.calls()).toBe(1);
	});

	it.each([
		["a TimeoutError", timeout],
		[
			"an AbortError",
			Object.assign(new Error("aborted"), { name: "AbortError" }),
		],
		["ECONNRESET", Object.assign(new Error("x"), { code: "ECONNRESET" })],
		["ETIMEDOUT", Object.assign(new Error("x"), { code: "ETIMEDOUT" })],
		["EPIPE", Object.assign(new Error("x"), { code: "EPIPE" })],
		[
			"an undici socket error",
			Object.assign(new Error("x"), { code: "UND_ERR_SOCKET" }),
		],
		["fetch failed", new TypeError("fetch failed")],
		["408", withStatus(408)],
		["429", withStatus(429)],
		["500", withStatus(500)],
		["503", withStatus(503)],
		["a string status 502", withStatus("502")],
		["403 with retry-after", withStatus(403, rateHeaders)],
		[
			"403 with an exhausted rate limit",
			withStatus(403, {
				response: { headers: { "x-ratelimit-remaining": "0" } },
			}),
		],
		[
			"403 naming the legacy abuse detection",
			Object.assign(
				new Error("You have triggered an abuse detection mechanism"),
				{ status: 403 },
			),
		],
		[
			"403 naming the secondary rate limit",
			Object.assign(new Error("You have exceeded a secondary rate limit"), {
				status: 403,
			}),
		],
	])("treats %s as ambiguous", async (_name, error) => {
		const gh = fakeGithub(() => ({ land: false, error }));
		const { store, lease } = await setup(gh);
		expect((await step(gh, store, lease, T0)).status).toBe("pending");
		expect((await store.get(RUN))?.state).toBe("posting_unknown");
	});

	it("treats a malformed createReview result as ambiguous and resolves it by marker", async () => {
		const gh = fakeGithub(() => ({ land: true, result: { id: "nope" } }));
		const { store, lease } = await setup(gh);
		expect((await step(gh, store, lease, T0)).status).toBe("pending");
		expect(await step(gh, store, lease, T0 + 15_000)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect(gh.calls()).toBe(1);
	});

	it.each([
		["400", withStatus(400)],
		["401", withStatus(401)],
		["403 without rate-limit signals", withStatus(403)],
		["404", withStatus(404)],
		["409", withStatus(409)],
		["422", withStatus(422)],
		[
			"400 carrying fetch failed",
			Object.assign(new TypeError("fetch failed"), { status: 400 }),
		],
		[
			"404 carrying an undici code",
			withStatus(404, { code: "UND_ERR_SOCKET" }),
		],
	])("a definitive %s is terminal after one marker lookup and never retried", async (_name, error) => {
		const gh = fakeGithub(() => ({ land: false, error }));
		const { store, lease } = await setup(gh);
		const failure = await step(gh, store, lease, T0).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(PostingError);
		expect(failure).toMatchObject({ kind: "rejected" });
		expect((failure as PostingError).cause).toBe(error);
		expect(gh.lookups).toHaveLength(2);
		const record = await store.get(RUN);
		expect(record?.state).toBe("failed");
		expect(record?.lookupDeadline).toBeUndefined();
		expect(await step(gh, store, lease, T0 + 2_000_000)).toEqual({
			status: "failed",
		});
		expect(gh.calls()).toBe(1);
	});

	it("a definitive error whose review actually landed records posted instead of failed", async () => {
		const gh = fakeGithub(() => ({ land: true, error: withStatus(403) }));
		const { store, lease } = await setup(gh);
		expect(await step(gh, store, lease, T0)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect((await store.get(RUN))?.state).toBe("posted");
		expect(gh.calls()).toBe(1);
	});

	it("an unclassified error keeps the state posting, preserves the cause and opens no window", async () => {
		const cause = new TypeError("Cannot read properties of undefined");
		const gh = fakeGithub(() => ({ land: false, error: cause }));
		const { store, lease } = await setup(gh);
		const failure = await step(gh, store, lease, T0).catch((e: unknown) => e);
		expect(failure).toBeInstanceOf(PostingError);
		expect(failure).toMatchObject({ kind: "unclassified" });
		expect((failure as PostingError).cause).toBe(cause);
		expect((failure as Error).message).not.toContain("Cannot read");
		const record = await store.get(RUN);
		expect(record?.state).toBe("posting");
		expect(record?.lookupDeadline).toBeUndefined();
		expect(gh.events.map((e) => e.type)).toEqual(["review_post_attempt"]);
	});

	it("a lookup that throws propagates with no state write and no POST", async () => {
		const prepare = {
			collected: async (_gh: Gh, _store: RunStore, _lease: Lease) => T0,
			posting: async (_gh: Gh, store: RunStore, lease: Lease) => {
				const r = await store.get(RUN);
				if (!r) throw new Error("record expected");
				await store.put(RUN, { ...r, state: "posting", attempts: 1 }, lease);
				return T0;
			},
			"posting_unknown past its deadline": async (
				_gh: Gh,
				store: RunStore,
				lease: Lease,
			) => {
				const r = await store.get(RUN);
				if (!r) throw new Error("record expected");
				await store.put(
					RUN,
					{
						...r,
						state: "posting_unknown",
						attempts: 1,
						lookupDeadline: T0 + 1,
					},
					lease,
				);
				return T0 + 1_000;
			},
		};
		for (const [name, make] of Object.entries(prepare)) {
			const gh = fakeGithub();
			const { store, lease } = await setup(gh);
			const at = await make(gh, store, lease);
			const before = JSON.stringify(await store.get(RUN));
			gh.state.failAllLookups = true;
			await expect(step(gh, store, lease, at), name).rejects.toThrow(
				"lookup inconclusive",
			);
			expect(gh.calls(), name).toBe(0);
			expect(JSON.stringify(await store.get(RUN)), name).toBe(before);
		}
	});

	it("a failing duplicate scan after a successful POST still returns posted and emits duplicate_scan_failed", async () => {
		const gh = fakeGithub();
		gh.state.failLookupAt = 2;
		const { store, lease } = await setup(gh);
		expect(await step(gh, store, lease, T0)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect(gh.events).toContainEqual({
			type: "duplicate_scan_failed",
			runId: RUN,
			errorName: "Error",
			errorCode: "EBUSY",
		});
		expect(JSON.stringify(gh.events)).not.toContain("inconclusive");
		expect((await store.get(RUN))?.state).toBe("posted");
		expect(gh.rescans).toHaveLength(1);
	});

	it("records the lowest id and emits duplicate_review with every id when two marked reviews exist", async () => {
		const gh = fakeGithub();
		const second = gh.land();
		const first = gh.land();
		expect(second).toBeLessThan(first);
		const { store, lease } = await setup(gh);
		const result = await step(gh, store, lease, T0);
		expect(result).toEqual({ status: "posted", reviewId: second });
		expect(gh.events).toContainEqual({
			type: "duplicate_review",
			runId: RUN,
			reviewIds: [second, first],
		});
		expect(gh.calls()).toBe(0);
	});

	it("a first POST that completes after the window is reported once by the later scan and never reposted", async () => {
		const gh = fakeGithub((call) => (call === 1 ? ambiguous : { land: true }));
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 600_000);
		expect(gh.events.filter((e) => e.type === "duplicate_review")).toEqual([]);
		gh.land();
		await scanForDuplicates(gh.deps, RUN, "abc");
		expect(gh.events.filter((e) => e.type === "duplicate_review")).toHaveLength(
			1,
		);
		expect(gh.calls()).toBe(2);
	});

	it("schedules the duplicate re-scan once, 15 minutes after the first POST attempt starts", async () => {
		const gh = fakeGithub(() => ({ land: true, advanceMs: 20_000 }));
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		expect(gh.rescans).toEqual([[RUN, T0 + 900_000]]);
		expect((await store.get(RUN))?.rescanScheduledFor).toBe(1);
		await step(gh, store, lease, T0 + 50_000);
		expect(gh.rescans).toHaveLength(1);
	});

	it("a run whose POSTs were ambiguous twice and ended unresolved has a re-scan 15 minutes after each attempt", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 600_000);
		await step(gh, store, lease, T0 + 1_200_000);
		expect((await store.get(RUN))?.state).toBe("unresolved");
		expect(gh.rescans).toEqual([
			[RUN, T0 + 900_000],
			[RUN, T0 + 600_000 + 900_000],
		]);
		expect((await store.get(RUN))?.rescanScheduledFor).toBe(2);
		await step(gh, store, lease, T0 + 1_300_000);
		expect(gh.rescans).toHaveLength(2);
	});

	it("catches up the re-scan on re-entry when the second attempt's scheduling failed", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		gh.state.rescanFails = true;
		await step(gh, store, lease, T0 + 600_000);
		expect((await store.get(RUN))?.rescanScheduledFor).toBe(1);
		gh.state.rescanFails = false;
		expect((await step(gh, store, lease, T0 + 615_000)).status).toBe("pending");
		expect(gh.rescans).toEqual([
			[RUN, T0 + 900_000],
			[RUN, T0 + 615_000 + 900_000],
		]);
		expect((await store.get(RUN))?.rescanScheduledFor).toBe(2);
	});

	it("reports a duplicate that is only visible at re-scan time after an unresolved run, and records a single late review", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 600_000);
		await step(gh, store, lease, T0 + 1_200_000);
		const first = gh.land();
		const second = gh.land();
		await scanForDuplicates(gh.deps, RUN, "abc");
		expect(gh.events).toContainEqual({
			type: "duplicate_review",
			runId: RUN,
			reviewIds: [first, second],
		});
		expect(await step(gh, store, lease, T0 + 1_300_000)).toEqual({
			status: "posted",
			reviewId: first,
		});
		expect(gh.calls()).toBe(2);
	});

	it("retries a failed re-scan scheduling when an unresolved run is re-entered", async () => {
		const gh = fakeGithub(() => ambiguous);
		gh.state.rescanFails = true;
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 600_000);
		await step(gh, store, lease, T0 + 1_200_000);
		expect((await store.get(RUN))?.rescanScheduledFor).toBeUndefined();
		gh.state.rescanFails = false;
		await step(gh, store, lease, T0 + 1_300_000);
		expect(gh.rescans).toEqual([[RUN, T0 + 1_300_000 + 900_000]]);
		expect((await store.get(RUN))?.rescanScheduledFor).toBe(2);
		await step(gh, store, lease, T0 + 1_400_000);
		expect(gh.rescans).toHaveLength(1);
	});

	it("aborts without POSTing when the lease can no longer be renewed", async () => {
		const gh = fakeGithub();
		const inner = createMemoryRunStore();
		const store: RunStore = { ...inner, renewLease: async () => false };
		const { lease } = await setup(gh, store);
		await expect(step(gh, store, lease, T0)).rejects.toThrow(/lease lost/);
		expect(gh.calls()).toBe(0);
		expect((await store.get(RUN))?.state).toBe("posting");
	});

	it("renews the lease right before the POST and then posts", async () => {
		const gh = fakeGithub();
		const inner = createMemoryRunStore();
		const order: string[] = [];
		const store: RunStore = {
			...inner,
			renewLease: async (lease) => {
				order.push("renew");
				return inner.renewLease(lease);
			},
		};
		const original = gh.deps.createReview;
		gh.deps.createReview = (sub, options) => {
			order.push("post");
			return original(sub, options);
		};
		const { lease } = await setup(gh, store);
		await step(gh, store, lease, T0);
		expect(order).toEqual(["renew", "post"]);
	});

	it("treats a posting record with no attempt count as one POST already sent", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		const base = await store.get(RUN);
		if (!base) throw new Error("record expected");
		await store.put(RUN, { ...base, state: "posting" }, lease);
		expect((await step(gh, store, lease, T0)).status).toBe("pending");
		expect((await step(gh, store, lease, T0 + 600_000)).status).toBe("pending");
		expect(gh.calls()).toBe(1);
		expect(await step(gh, store, lease, T0 + 1_200_001)).toEqual({
			status: "unresolved",
		});
		expect(gh.calls()).toBe(1);
	});

	it.each([
		["throws", () => Promise.reject(new Error("emit boom")), "async"],
		[
			"throws synchronously",
			() => {
				throw new Error("emit boom");
			},
			"sync",
		],
	])("an emit that %s does not abort or alter the step", async (_n, boom) => {
		const gh = fakeGithub(() => ambiguous);
		gh.state.emit = boom as () => Promise<void>;
		const { store, lease } = await setup(gh);
		expect((await step(gh, store, lease, T0)).status).toBe("pending");
		const id = gh.land();
		expect(await step(gh, store, lease, T0 + 15_000)).toEqual({
			status: "posted",
			reviewId: id,
		});
		await new Promise((resolve) => setImmediate(resolve));
	});

	it("a stale lease cannot move the state or post", async () => {
		const gh = fakeGithub();
		const { store, lease: stale } = await setup(gh);
		await store.releaseLease(stale);
		const live = await store.acquireLease(RUN, "other", 600_000);
		if (!live) throw new Error("lease expected");
		await expect(step(gh, store, stale, T0)).rejects.toThrow(/lease lost/);
		expect(gh.calls()).toBe(0);
		expect((await store.get(RUN))?.state).toBe("collected");
	});

	it("a stale lease cannot record posted even when a marked review exists", async () => {
		const gh = fakeGithub();
		gh.land();
		const { store, lease: stale } = await setup(gh);
		await store.releaseLease(stale);
		const live = await store.acquireLease(RUN, "other", 600_000);
		if (!live) throw new Error("lease expected");
		await expect(step(gh, store, stale, T0)).rejects.toThrow(/lease lost/);
		expect(gh.calls()).toBe(0);
		expect((await store.get(RUN))?.state).toBe("collected");
	});

	it("the stored submission is byte-identical across re-entries", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		const before = JSON.stringify((await store.get(RUN))?.submission);
		await step(gh, store, lease, T0);
		await step(gh, store, lease, T0 + 15_000);
		await step(gh, store, lease, T0 + 600_000);
		expect(JSON.stringify((await store.get(RUN))?.submission)).toBe(before);
		expect(gh.calls()).toBeGreaterThanOrEqual(1);
		expect(gh.created).toHaveLength(gh.calls());
		for (const sent of gh.created) expect(JSON.stringify(sent)).toBe(before);
	});

	it("a posting_unknown record past its deadline posts once more", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		const base = await store.get(RUN);
		if (!base) throw new Error("record expected");
		await store.put(
			RUN,
			{
				...base,
				state: "posting_unknown",
				attempts: 1,
				lookupDeadline: T0 + 50,
			},
			lease,
		);
		expect((await step(gh, store, lease, T0 + 100)).status).toBe("posted");
		expect(gh.calls()).toBe(1);
	});

	it("rejects a posting_unknown record without a deadline as corrupt before any lookup or POST", async () => {
		const gh = fakeGithub();
		const kv = createFakeKv();
		const store = createKvRunStore(kv);
		const lease = await store.acquireLease(RUN, "w", 600_000);
		if (!lease) throw new Error("lease expected");
		await store.put(RUN, { state: "collected", updatedAt: T0 }, lease);
		await storeSubmission(gh.deps, store, lease, RUN, submission());
		const base = await store.get(RUN);
		if (!base) throw new Error("record expected");
		await store.put(
			RUN,
			{ ...base, state: "posting_unknown", attempts: 1 },
			lease,
		);
		await expect(step(gh, store, lease, T0 + 100)).rejects.toBeInstanceOf(
			CorruptRunRecordError,
		);
		expect(gh.lookups).toHaveLength(0);
		expect(gh.calls()).toBe(0);
	});

	it("posted clears the lookup deadline", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		gh.land();
		await step(gh, store, lease, T0 + 15_000);
		const record = await store.get(RUN);
		expect(record?.state).toBe("posted");
		expect(record?.lookupDeadline).toBeUndefined();
	});
});

describe("crash injection", () => {
	it("recovers when the process dies between persisting the submission and entering posting", async () => {
		const { store, flag } = crashingStore({
			state: "posting",
			nth: 1,
			when: "before",
		});
		const gh = fakeGithub();
		const { lease } = await setup(gh, store);
		flag.armed = true;
		await expect(step(gh, store, lease, T0)).rejects.toThrow("crash");
		expect(gh.calls()).toBe(0);
		flag.armed = false;
		expect((await step(gh, store, lease, T0 + 1)).status).toBe("posted");
		expect(gh.calls()).toBe(1);
	});

	it("recovers when the process dies between POST acceptance and the posted write, with the rescan already scheduled", async () => {
		const { store, flag } = crashingStore({
			state: "posted",
			nth: 1,
			when: "before",
		});
		const gh = fakeGithub();
		const { lease } = await setup(gh, store);
		flag.armed = true;
		await expect(step(gh, store, lease, T0)).rejects.toThrow("crash");
		expect(gh.rescans).toEqual([[RUN, T0 + 900_000]]);
		expect((await store.get(RUN))?.state).toBe("posting");
		flag.armed = false;
		expect(await step(gh, store, lease, T0 + 1)).toEqual({
			status: "posted",
			reviewId: 100,
		});
		expect(gh.calls()).toBe(1);
	});

	it("keeps the state posting when the posting_unknown write fails, and the re-entry opens a window without another POST", async () => {
		const { store, flag } = crashingStore({
			state: "posting_unknown",
			nth: 1,
			when: "before",
		});
		const gh = fakeGithub(() => ambiguous);
		const { lease } = await setup(gh, store);
		flag.armed = true;
		await expect(step(gh, store, lease, T0)).rejects.toThrow("crash");
		expect((await store.get(RUN))?.state).toBe("posting");
		flag.armed = false;
		expect((await step(gh, store, lease, T0 + 1)).status).toBe("pending");
		expect(gh.calls()).toBe(1);
	});

	it("never posts a third time when the post-deadline posting write is followed by a crash", async () => {
		const { store, flag } = crashingStore({
			state: "posting",
			nth: 2,
			when: "after",
		});
		const gh = fakeGithub(() => ambiguous);
		const { lease } = await setup(gh, store);
		flag.armed = true;
		await step(gh, store, lease, T0);
		await expect(step(gh, store, lease, T0 + 600_000)).rejects.toThrow("crash");
		expect(gh.calls()).toBe(1);
		flag.armed = false;
		expect((await step(gh, store, lease, T0 + 600_001)).status).toBe("pending");
		expect(await step(gh, store, lease, T0 + 1_300_000)).toEqual({
			status: "unresolved",
		});
		expect(gh.calls()).toBe(1);
	});

	it("keeps the state posting when the failed write crashes, and the re-entry does not post again", async () => {
		const { store, flag } = crashingStore({
			state: "failed",
			nth: 1,
			when: "before",
		});
		const gh = fakeGithub(() => ({ land: false, error: withStatus(422) }));
		const { lease } = await setup(gh, store);
		flag.armed = true;
		await expect(step(gh, store, lease, T0)).rejects.toThrow("crash");
		expect((await store.get(RUN))?.state).toBe("posting");
		flag.armed = false;
		expect((await step(gh, store, lease, T0 + 1)).status).toBe("pending");
		expect(gh.calls()).toBe(1);
	});
});

describe("storeSubmission", () => {
	it("persists the submission while collected and keeps the first copy", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		expect((await store.get(RUN))?.submission).toEqual(submission());
		await storeSubmission(gh.deps, store, lease, RUN, submission());
		expect(gh.events).toEqual([]);
	});

	it("emits submission_differs and keeps the first copy when a second payload differs", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		await storeSubmission(gh.deps, store, lease, RUN, {
			...submission(),
			body: `${MARKER} changed`,
		});
		expect((await store.get(RUN))?.submission).toEqual(submission());
		expect(gh.events).toEqual([{ type: "submission_differs", runId: RUN }]);
	});

	it("ignores extra and undefined keys when comparing a second payload", async () => {
		const gh = fakeGithub();
		const { store, lease } = await setup(gh);
		const noisy = {
			...submission(),
			extra: "ignored",
			checkRun: submission().checkRun,
			comments: [{ ...submission().comments[0], start_line: undefined }],
		} as unknown as StoredSubmission;
		await storeSubmission(gh.deps, store, lease, RUN, noisy);
		expect(gh.events).toEqual([]);
	});

	it("does not throw for a retried caller after posting started", async () => {
		const gh = fakeGithub(() => ambiguous);
		const { store, lease } = await setup(gh);
		await step(gh, store, lease, T0);
		await expect(
			storeSubmission(gh.deps, store, lease, RUN, submission()),
		).resolves.toBeUndefined();
	});

	it("rejects a missing record, a state that is not collected, an invalid marker and a malformed payload", async () => {
		const gh = fakeGithub();
		const store = createMemoryRunStore();
		const lease = await store.acquireLease(RUN, "w", 600_000);
		if (!lease) throw new Error("lease expected");
		await expect(
			storeSubmission(gh.deps, store, lease, RUN, submission()),
		).rejects.toMatchObject({ kind: "missing_record" });

		await store.put(RUN, { state: "running", updatedAt: T0 }, lease);
		await expect(
			storeSubmission(gh.deps, store, lease, RUN, submission()),
		).rejects.toMatchObject({ kind: "bad_state" });

		await store.put(RUN, { state: "collected", updatedAt: T0 }, lease);
		await expect(
			storeSubmission(gh.deps, store, lease, RUN, {
				...submission(),
				body: "no marker",
			}),
		).rejects.toMatchObject({ kind: "invalid_submission" });
		await expect(
			storeSubmission(gh.deps, store, lease, RUN, {
				...submission(),
				pullNumber: 1.5,
			}),
		).rejects.toMatchObject({ kind: "invalid_submission" });
		expect((await store.get(RUN))?.submission).toBeUndefined();
	});

	it("cannot write with a stale lease", async () => {
		const gh = fakeGithub();
		const store = createMemoryRunStore();
		const stale = await store.acquireLease(RUN, "w", 600_000);
		if (!stale) throw new Error("lease expected");
		await store.put(RUN, { state: "collected", updatedAt: T0 }, stale);
		await store.releaseLease(stale);
		await store.acquireLease(RUN, "other", 600_000);
		await expect(
			storeSubmission(gh.deps, store, stale, RUN, submission()),
		).rejects.toThrow(/lease lost/);
		expect((await store.get(RUN))?.submission).toBeUndefined();
	});
});
