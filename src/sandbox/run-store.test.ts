import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newRunId } from "./run-id.js";
import { createMemoryRunStore } from "./run-store.js";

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

	it("releases a lease so it can be taken again", async () => {
		const store = createMemoryRunStore();
		const lease = await store.acquireLease("run-1", "a", 60000);
		if (!lease) throw new Error("lease expected");
		await store.releaseLease(lease);
		expect(await store.acquireLease("run-1", "b", 60000)).not.toBeNull();
	});
});

describe("newRunId", () => {
	it("makes 26-character Crockford ULIDs that sort by time", () => {
		const a = newRunId(1_700_000_000_000);
		const b = newRunId(1_700_000_000_001);
		expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(a < b).toBe(true);
	});
});
