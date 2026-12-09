import { describe, expect, it } from "vitest";
import { createFakeKv } from "../feedback/kv.fake.js";
import { CountingSemaphore } from "./semaphore.js";

function make(limit = 2, ttlMs = 60_000) {
	const kv = createFakeKv();
	const time = { now: 1_000_000 };
	const semaphore = new CountingSemaphore(kv, {
		key: "sem:test",
		limit,
		ttlMs,
		clock: () => time.now,
	});
	return { kv, time, semaphore };
}

describe("CountingSemaphore", () => {
	it("semaphore admits up to the limit and releases on crash recovery", async () => {
		const { semaphore, time } = make(2, 60_000);
		expect(await semaphore.acquire("a")).toBe("taken");
		expect(await semaphore.acquire("b")).toBe("taken");
		expect(await semaphore.acquire("c")).toBe("full");

		time.now += 60_001;
		expect(await semaphore.acquire("c")).toBe("taken");
		expect(await semaphore.acquire("d")).toBe("taken");
		expect(await semaphore.acquire("e")).toBe("full");
	});

	it("re-acquiring a held permit succeeds without taking a second one and refreshes it", async () => {
		const { semaphore, time } = make(1, 60_000);
		expect(await semaphore.acquire("a")).toBe("taken");
		time.now += 40_000;
		expect(await semaphore.acquire("a")).toBe("held");
		time.now += 40_000;
		expect(await semaphore.acquire("b")).toBe("full");
	});

	it("release frees the permit and is idempotent", async () => {
		const { semaphore } = make(1);
		await semaphore.acquire("a");
		await semaphore.release("a");
		await semaphore.release("a");
		expect(await semaphore.acquire("b")).toBe("taken");
		await semaphore.release("a");
		expect(await semaphore.acquire("c")).toBe("full");
	});

	it.each([0, -1, 1.5, Number.NaN])("rejects %s as a limit or ttl", (bad) => {
		const kv = createFakeKv();
		const options = { key: "k", limit: 1, ttlMs: 1000, clock: Date.now };
		expect(
			() => new CountingSemaphore(kv, { ...options, limit: bad }),
		).toThrow();
		expect(
			() => new CountingSemaphore(kv, { ...options, ttlMs: bad }),
		).toThrow();
	});
});
