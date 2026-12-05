import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeKv } from "../feedback/kv.fake.js";
import { interleaveBeforeWrite } from "./interleave.fake.js";
import { createMemoryRunStore } from "./run-store.fake.js";
import { CorruptRunRecordError, createKvRunStore } from "./run-store.js";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

describe("RunStore", () => {
	it("a second lease acquire fails until TTL passes", async () => {
		const store = createMemoryRunStore();
		const first = await store.acquireLease("run-1", "a", 5000);
		expect(first).not.toBeNull();
		expect(await store.acquireLease("run-1", "b", 5000)).toBeNull();

		vi.advanceTimersByTime(5001);
		expect(await store.acquireLease("run-1", "b", 5000)).not.toBeNull();
	});

	it("renewLease fails after expiry", async () => {
		const store = createMemoryRunStore();
		const lease = await store.acquireLease("run-1", "a", 5000);
		if (!lease) throw new Error("lease expected");
		vi.advanceTimersByTime(3000);
		expect(await store.renewLease(lease)).toBe(true);
		vi.advanceTimersByTime(4000);
		expect(await store.renewLease(lease)).toBe(true);
		vi.advanceTimersByTime(5001);
		expect(await store.renewLease(lease)).toBe(false);
	});

	it("fences put to the live lease holder", async () => {
		const store = createMemoryRunStore();
		const stale = await store.acquireLease("run-1", "a", 1000);
		if (!stale) throw new Error("lease expected");
		vi.advanceTimersByTime(1001);
		const live = await store.acquireLease("run-1", "b", 1000);
		if (!live) throw new Error("lease expected");

		const record = { state: "running" as const, updatedAt: 1 };
		await expect(store.put("run-1", record, stale)).rejects.toThrow(
			/lease lost/,
		);
		await store.put("run-1", record, live);
		expect(await store.get("run-1")).toEqual(record);
		expect(await store.get("missing")).toBeNull();
	});

	it("rejects a put whose lease belongs to another run and leaves that run untouched", async () => {
		const store = createMemoryRunStore();
		const lease1 = await store.acquireLease("run-1", "a", 60_000);
		if (!lease1) throw new Error("lease expected");
		await expect(
			store.put("run-2", { state: "created", updatedAt: 1 }, lease1),
		).rejects.toThrow(/lease lost/);
		expect(await store.get("run-2")).toBeNull();
	});

	it("releases a lease so it can be taken again", async () => {
		const store = createMemoryRunStore();
		const lease = await store.acquireLease("run-1", "a", 60000);
		if (!lease) throw new Error("lease expected");
		await store.releaseLease(lease);
		expect(await store.acquireLease("run-1", "b", 60000)).not.toBeNull();
	});

	it("rejects a put after the lease expired and nobody re-acquired", async () => {
		const store = createMemoryRunStore();
		const lease = await store.acquireLease("run-1", "a", 1000);
		if (!lease) throw new Error("lease expected");
		vi.advanceTimersByTime(1001);
		await expect(
			store.put("run-1", { state: "running", updatedAt: 1 }, lease),
		).rejects.toThrow(/lease lost/);
		expect(await store.get("run-1")).toBeNull();
	});

	it("applies a seven day TTL to the record", async () => {
		const store = createMemoryRunStore();
		const lease = await store.acquireLease("run-1", "a", 60_000);
		if (!lease) throw new Error("lease expected");
		await store.put(
			"run-1",
			{ state: "posted", updatedAt: 1, postedReviewId: 5 },
			lease,
		);
		vi.advanceTimersByTime(7 * 24 * 3600 * 1000 - 1000);
		expect(await store.get("run-1")).not.toBeNull();
		vi.advanceTimersByTime(2000);
		expect(await store.get("run-1")).toBeNull();
	});

	it.each([
		[1500, 2000],
		[0, 1000],
		[1000, 1000],
	])("rounds a %ims lease up to whole seconds (%ims)", async (ttlMs, liveMs) => {
		const store = createMemoryRunStore();
		await store.acquireLease("run-1", "a", ttlMs);
		vi.advanceTimersByTime(liveMs - 1);
		expect(await store.acquireLease("run-1", "b", 1000)).toBeNull();
		vi.advanceTimersByTime(2);
		expect(await store.acquireLease("run-1", "b", 1000)).not.toBeNull();
	});

	it("a stale renew does not extend the live lease past its own TTL", async () => {
		const store = createMemoryRunStore();
		const stale = await store.acquireLease("run-1", "a", 10_000);
		if (!stale) throw new Error("lease expected");
		vi.advanceTimersByTime(10_001);
		const live = await store.acquireLease("run-1", "b", 2000);
		if (!live) throw new Error("lease expected");

		expect(await store.renewLease(stale)).toBe(false);
		vi.advanceTimersByTime(2001);
		expect(await store.acquireLease("run-1", "c", 1000)).not.toBeNull();
	});

	it("a stale put leaves the existing record intact", async () => {
		const store = createMemoryRunStore();
		const stale = await store.acquireLease("run-1", "a", 1000);
		if (!stale) throw new Error("lease expected");
		vi.advanceTimersByTime(1001);
		const live = await store.acquireLease("run-1", "b", 60_000);
		if (!live) throw new Error("lease expected");
		const kept = { state: "collected" as const, updatedAt: 5 };
		await store.put("run-1", kept, live);

		await expect(
			store.put("run-1", { state: "cancelled", updatedAt: 9 }, stale),
		).rejects.toThrow(/lease lost/);
		expect(await store.get("run-1")).toEqual(kept);
	});

	it.each([
		["a bare string", '"5"'],
		["an empty object", "{}"],
		["an unknown state", '{"state":"exploded","updatedAt":1}'],
		["a non-numeric updatedAt", '{"state":"posted","updatedAt":"1"}'],
		["invalid JSON", "{not json"],
	])("throws CorruptRunRecordError for %s", async (_name, raw) => {
		const kv = createFakeKv();
		await kv.set("run:run-1", raw);
		const error = await createKvRunStore(kv)
			.get("run-1")
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(CorruptRunRecordError);
		expect((error as CorruptRunRecordError).runId).toBe("run-1");
		expect((error as Error).message).not.toContain(raw);
	});

	it.each([
		["invalid JSON naming the input", "secret-token-abc"],
		[
			"a schema mismatch naming the input",
			'{"state":"secret-token-abc","updatedAt":1}',
		],
		[
			"a value of the wrong type",
			'{"state":"posted","updatedAt":"secret-token-abc"}',
		],
	])("never echoes record content in the error for %s", async (_name, raw) => {
		const kv = createFakeKv();
		await kv.set("run:run-1", raw);
		const error = await createKvRunStore(kv)
			.get("run-1")
			.catch((e: unknown) => e);
		expect(error).toBeInstanceOf(CorruptRunRecordError);
		expect((error as Error).message).not.toContain("secret");
	});

	it.each([
		[
			"posting_unknown without a lookup deadline",
			'{"state":"posting_unknown","updatedAt":1}',
		],
		["posted without a review id", '{"state":"posted","updatedAt":1}'],
		[
			"a submission with a non-integer pull number",
			'{"state":"collected","updatedAt":1,"submission":{"owner":"o","repo":"r","pullNumber":1.5,"headSha":"a","event":"COMMENT","body":"b","comments":[],"checkRun":null,"metadata":{}}}',
		],
		[
			"a submission with an oversized body",
			`{"state":"collected","updatedAt":1,"submission":{"owner":"o","repo":"r","pullNumber":1,"headSha":"a","event":"COMMENT","body":"${"x".repeat(70_000)}","comments":[],"checkRun":null,"metadata":{}}}`,
		],
	])("throws CorruptRunRecordError for %s", async (_name, raw) => {
		const kv = createFakeKv();
		await kv.set("run:run-1", raw);
		await expect(createKvRunStore(kv).get("run-1")).rejects.toBeInstanceOf(
			CorruptRunRecordError,
		);
	});

	it.each([
		"posting",
		"posting_unknown",
		"failed",
		"unresolved",
	])("throws CorruptRunRecordError for %s without a stored submission", async (state) => {
		const kv = createFakeKv();
		const extra = state === "posting_unknown" ? ',"lookupDeadline":1' : "";
		await kv.set("run:run-1", `{"state":"${state}","updatedAt":1${extra}}`);
		await expect(createKvRunStore(kv).get("run-1")).rejects.toBeInstanceOf(
			CorruptRunRecordError,
		);
	});

	it("round-trips the posting fields", async () => {
		const store = createMemoryRunStore();
		const lease = await store.acquireLease("run-1", "a", 5000);
		if (!lease) throw new Error("lease expected");
		const record = {
			state: "posting_unknown" as const,
			updatedAt: 1,
			attempts: 2,
			lookupDeadline: 99,
			submission: {
				owner: "o",
				repo: "r",
				pullNumber: 1,
				headSha: "a",
				event: "COMMENT" as const,
				body: "b",
				comments: [],
				checkRun: null,
				metadata: {},
			},
		};
		await store.put("run-1", record, lease);
		expect(await store.get("run-1")).toEqual(record);
		const posted = { ...record, state: "posted" as const, postedReviewId: 7 };
		await store.put("run-1", posted, lease);
		expect(await store.get("run-1")).toEqual(posted);
		await store.put(
			"run-1",
			{ state: "unresolved", updatedAt: 2, submission: record.submission },
			lease,
		);
		expect((await store.get("run-1"))?.state).toBe("unresolved");
	});

	it("returns null for a run that has no record", async () => {
		expect(await createKvRunStore(createFakeKv()).get("run-1")).toBeNull();
	});

	describe("when another holder takes over between read and write", () => {
		async function setup() {
			const inner = createFakeKv();
			const seed = createKvRunStore(inner);
			const stale = await seed.acquireLease("run-1", "a", 1000);
			if (!stale) throw new Error("lease expected");
			let live: Awaited<ReturnType<typeof seed.acquireLease>> = null;
			const store = createKvRunStore(
				interleaveBeforeWrite(inner, async () => {
					vi.advanceTimersByTime(1001);
					live = await seed.acquireLease("run-1", "b", 60_000);
				}),
			);
			return { inner, seed, store, stale, live: () => live };
		}

		it("a stale release does not delete the new holder's lease", async () => {
			const { seed, store, stale } = await setup();
			await store.releaseLease(stale);
			expect(await seed.acquireLease("run-1", "c", 1000)).toBeNull();
		});

		it("a stale renew does not overwrite the new holder's token", async () => {
			const { inner, store, stale, live } = await setup();
			expect(await store.renewLease(stale)).toBe(false);
			expect(await inner.get("run-lease:run-1")).toBe(live()?.token);
		});

		it("a stale put is rejected and writes nothing", async () => {
			const { seed, store, stale } = await setup();
			await expect(
				store.put("run-1", { state: "running", updatedAt: 1 }, stale),
			).rejects.toThrow(/lease lost/);
			expect(await seed.get("run-1")).toBeNull();
		});
	});
});
