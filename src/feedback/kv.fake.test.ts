import { afterEach, describe, expect, it, vi } from "vitest";
import { createFakeKv } from "./kv.fake.js";
import { CLAIM_ACQUIRE } from "./kv-scripts.js";

describe("createFakeKv", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	it("setNx is atomic and honors ttlSeconds as a stale-lock backstop", async () => {
		vi.useFakeTimers();
		const kv = createFakeKv();

		// First claim succeeds; a competing claim on the same key is rejected.
		expect(await kv.setNx("claim", "first", 1200)).toBe(true);
		expect(await kv.setNx("claim", "second", 1200)).toBe(false);
		expect(await kv.get("claim")).toBe("first");

		// Just before TTL the claim still holds.
		vi.advanceTimersByTime(1199_000);
		expect(await kv.setNx("claim", "third", 1200)).toBe(false);

		// After TTL the claim auto-expires and a new claim can be acquired.
		vi.advanceTimersByTime(2_000);
		expect(await kv.get("claim")).toBeNull();
		expect(await kv.setNx("claim", "fourth", 1200)).toBe(true);
		expect(await kv.get("claim")).toBe("fourth");
	});

	it("stores and reads strings with del", async () => {
		const kv = createFakeKv();
		await kv.set("a", "1");
		expect(await kv.get("a")).toBe("1");
		expect(await kv.get("missing")).toBeNull();
		await kv.del("a");
		expect(await kv.get("a")).toBeNull();
	});

	it("zrangebyscore returns members in score order within inclusive bounds", async () => {
		const kv = createFakeKv();
		await kv.zadd("z", 30, "c");
		await kv.zadd("z", 10, "a");
		await kv.zadd("z", 20, "b");
		expect(await kv.zrangebyscore("z", 15, "+inf")).toEqual(["b", "c"]);
		expect(await kv.zrangebyscore("z", "-inf", 25)).toEqual(["a", "b"]);
	});

	it("zrangebyscore on a missing key returns []", async () => {
		expect(await createFakeKv().zrangebyscore("nope", "-inf", "+inf")).toEqual(
			[],
		);
	});

	it("zremrangebyscore removes matching members and supports exclusive '(' bounds", async () => {
		const kv = createFakeKv();
		await kv.zadd("z", 10, "a");
		await kv.zadd("z", 20, "b");
		const removed = await kv.zremrangebyscore("z", "-inf", "(20");
		expect(removed).toBe(1);
		expect(await kv.zrangebyscore("z", "-inf", "+inf")).toEqual(["b"]);
	});

	it("orders equal scores by bytes, not UTF-16 units", async () => {
		const kv = createFakeKv();
		await kv.zadd("z", 1, "\u{1F600}");
		await kv.zadd("z", 1, "\uFF5E");

		expect(await kv.zrangebyscore("z", "-inf", "+inf")).toEqual([
			"\uFF5E",
			"\u{1F600}",
		]);
	});

	it("zrangebyscore orders equal scores lexicographically and honours a limit", async () => {
		const kv = createFakeKv();
		await kv.zadd("z", 5, "b");
		await kv.zadd("z", 5, "a");
		await kv.zadd("z", 1, "z");

		expect(await kv.zrangebyscore("z", "-inf", "+inf")).toEqual([
			"z",
			"a",
			"b",
		]);
		expect(await kv.zrangebyscore("z", "-inf", "+inf", 2)).toEqual(["z", "a"]);
		expect(await kv.zrangebyscore("z", "-inf", "+inf", 0)).toEqual([]);
	});

	it("zrem removes one member and reports whether it existed", async () => {
		const kv = createFakeKv();
		await kv.zadd("z", 1, "a");
		expect(await kv.zrem("z", "a")).toBe(1);
		expect(await kv.zrem("z", "a")).toBe(0);
		expect(await kv.zrangebyscore("z", "-inf", "+inf")).toEqual([]);
	});

	it("incr counts from one, keeps counting, and expires with its ttl", async () => {
		vi.useFakeTimers();
		try {
			const kv = createFakeKv();

			expect(await kv.incr("c", 60)).toBe(1);
			expect(await kv.incr("c", 60)).toBe(2);
			expect(kv._ttlSeconds("c")).toBe(60);

			vi.advanceTimersByTime(61_000);
			expect(await kv.get("c")).toBeNull();
			expect(await kv.incr("c", 60)).toBe(1);
		} finally {
			vi.useRealTimers();
		}
	});

	it("lpush prepends", async () => {
		const kv = createFakeKv();
		await kv.lpush("l", "x");
		await kv.lpush("l", "y");
		expect(kv._dump().lists.get("l")).toEqual(["y", "x"]);
	});
});

describe("createFakeKv eval", () => {
	it("throws on a script it does not know", async () => {
		await expect(createFakeKv().eval("return 1", [], [])).rejects.toThrow(
			/unknown script/,
		);
	});

	it("honours the TTL a script sets", async () => {
		vi.useFakeTimers();
		try {
			const kv = createFakeKv();
			await kv.eval(CLAIM_ACQUIRE, ["k"], ["a", '{"runId":"a"}', "10"]);
			vi.advanceTimersByTime(9_999);
			expect(await kv.get("k")).not.toBeNull();
			vi.advanceTimersByTime(2);
			expect(await kv.get("k")).toBeNull();
		} finally {
			vi.useRealTimers();
		}
	});

	it.each([
		1.5,
		0,
		-1,
		Number.NaN,
	])("set and setNx reject the TTL %s as Redis does", async (ttl) => {
		const kv = createFakeKv();
		await expect(kv.set("k", "v", ttl)).rejects.toThrow(/TTL/);
		await expect(kv.setNx("k", "v", ttl)).rejects.toThrow(/TTL/);
	});

	it("set without a TTL stays allowed", async () => {
		const kv = createFakeKv();
		await kv.set("k", "v");
		expect(await kv.get("k")).toBe("v");
	});
});
