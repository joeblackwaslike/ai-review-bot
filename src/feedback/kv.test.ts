import { beforeEach, describe, expect, it, vi } from "vitest";

const redisSet = vi.hoisted(() => vi.fn(async () => "OK"));
vi.mock("@upstash/redis", () => ({
	Redis: vi.fn(() => ({ set: redisSet })),
}));

import { createUpstashKv } from "./kv.js";

beforeEach(() => {
	redisSet.mockClear();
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
