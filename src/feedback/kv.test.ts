import { beforeEach, describe, expect, it, vi } from "vitest";

const redisSet = vi.hoisted(() => vi.fn(async () => "OK"));
const redisZrange = vi.hoisted(() => vi.fn(async () => ["a"]));
vi.mock("@upstash/redis", () => ({
	Redis: vi.fn(() => ({ set: redisSet, zrange: redisZrange })),
}));

import { createUpstashKv } from "./kv.js";

beforeEach(() => {
	redisSet.mockClear();
	redisZrange.mockClear();
	process.env.KV_REST_API_URL = "https://kv.test";
	process.env.KV_REST_API_TOKEN = "t";
});

describe("createUpstashKv set", () => {
	it("sets with no expiry only when the TTL is undefined", async () => {
		await createUpstashKv().set("k", "v");
		expect(redisSet).toHaveBeenCalledWith("k", "v");
	});

	it.each([
		0, -1,
	])("passes an EX of %i to Redis so it rejects it", async (ttl) => {
		await createUpstashKv().set("k", "v", ttl);
		expect(redisSet).toHaveBeenCalledWith("k", "v", { ex: ttl });
	});

	it("passes a positive TTL as EX", async () => {
		await createUpstashKv().set("k", "v", 60);
		expect(redisSet).toHaveBeenCalledWith("k", "v", { ex: 60 });
	});
});

describe("createUpstashKv zrangebyscore", () => {
	it("asks Redis for offset 0 and count `limit` when a limit is given", async () => {
		await createUpstashKv().zrangebyscore("z", "-inf", "+inf", 7);

		expect(redisZrange).toHaveBeenCalledWith("z", "-inf", "+inf", {
			byScore: true,
			offset: 0,
			count: 7,
		});
	});

	it("passes no offset or count without a limit", async () => {
		await createUpstashKv().zrangebyscore("z", 1, 2);

		expect(redisZrange).toHaveBeenCalledWith("z", 1, 2, { byScore: true });
	});

	it("passes a limit of 0 through as count 0", async () => {
		await createUpstashKv().zrangebyscore("z", 1, 2, 0);

		expect(redisZrange).toHaveBeenCalledWith("z", 1, 2, {
			byScore: true,
			offset: 0,
			count: 0,
		});
	});
});
