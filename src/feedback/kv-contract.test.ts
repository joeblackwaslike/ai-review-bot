import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { createFakeKv } from "./kv.fake.js";
import {
	CLAIM_ACQUIRE,
	CLAIM_RELEASE,
	CLAIM_RENEW,
	DEL_IF_EQ,
	DEL_RECORD_IF_HELD,
	EXPIRE_IF_EQ,
	INCR_WITH_TTL,
	SEM_ACQUIRE,
	SET_IF_HELD,
	ZREM_IF_HELD,
	ZREM_IF_STALE,
} from "./kv-scripts.js";

interface Backend {
	eval(script: string, keys: string[], args: string[]): Promise<unknown>;
	get(key: string): Promise<string | null>;
	set(key: string, value: string, ttlSeconds: number): Promise<void>;
	ttl(key: string): Promise<number>;
	zadd(key: string, score: number, member: string): Promise<void>;
	zscore(key: string, member: string): Promise<string | null>;
}

function fakeBackend(): Backend {
	const kv = createFakeKv();
	return {
		eval: (script, keys, args) => kv.eval(script, keys, args),
		get: (key) => kv.get(key),
		set: async (key, value, ttl) => {
			await kv.set(key, value, ttl);
		},
		ttl: async (key) => kv._ttlSeconds(key),
		zadd: async (key, score, member) => {
			await kv.zadd(key, score, member);
		},
		zscore: async (key, member) => {
			const score = kv._dump().zsets.get(key)?.get(member);
			return score === undefined ? null : String(score);
		},
	};
}

function parseReply(out: string): unknown {
	const text = out.trim();
	if (text.startsWith("(error)")) throw new Error(text);
	if (text === "(nil)") return null;
	if (text === "OK") return text;
	const integer = /^\(integer\) (-?\d+)$/.exec(text);
	if (integer) return Number(integer[1]);
	return JSON.parse(text);
}

function redisBackend(container: string): Backend {
	const cli = (...args: string[]): unknown =>
		parseReply(
			execFileSync(
				"docker",
				["exec", container, "redis-cli", "--no-raw", ...args],
				{
					encoding: "utf8",
				},
			),
		);
	return {
		eval: async (script, keys, args) =>
			cli("EVAL", script, String(keys.length), ...keys, ...args),
		get: async (key) => cli("GET", key) as string | null,
		set: async (key, value, ttl) => {
			cli("SET", key, value, "EX", String(ttl));
		},
		ttl: async (key) => cli("TTL", key) as number,
		zadd: async (key, score, member) => {
			cli("ZADD", key, String(score), member);
		},
		zscore: async (key, member) => cli("ZSCORE", key, member) as string | null,
	};
}

const container = process.env.REDIS_CONTAINER;
const backends: { name: string; enabled: boolean; make: () => Backend }[] = [
	{ name: "fake", enabled: true, make: fakeBackend },
	{
		name: "redis",
		enabled: Boolean(container),
		make: () => redisBackend(container as string),
	},
];

const claim = (runId: string) =>
	JSON.stringify({ runId, startedAt: "2026-12-04T00:00:00.000Z" });

describe.each(backends)("kv scripts ($name)", ({ enabled, make }) => {
	describe.skipIf(!enabled)("contract", () => {
		const key = () => `contract:${randomUUID()}`;

		it("CLAIM_ACQUIRE sets an absent claim and replies the number 1", async () => {
			const kv = make();
			const k = key();
			expect(await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "100"])).toBe(
				1,
			);
			expect(JSON.parse((await kv.get(k)) as string).runId).toBe("a");
			expect(await kv.ttl(k)).toBeGreaterThan(0);
			expect(await kv.ttl(k)).toBeLessThanOrEqual(100);
		});

		it("CLAIM_ACQUIRE by the same run refreshes the TTL, by another run refuses", async () => {
			const kv = make();
			const k = key();
			await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "100"]);
			expect(await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "500"])).toBe(
				1,
			);
			expect(await kv.ttl(k)).toBeGreaterThan(100);
			expect(await kv.eval(CLAIM_ACQUIRE, [k], ["b", claim("b"), "500"])).toBe(
				0,
			);
			expect(JSON.parse((await kv.get(k)) as string).runId).toBe("a");
		});

		it("CLAIM_ACQUIRE refuses over a legacy plain-timestamp value and leaves it alone", async () => {
			const kv = make();
			const k = key();
			await kv.set(k, "2026-12-04T00:00:00.000Z", 100);
			expect(await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "100"])).toBe(
				0,
			);
			expect(await kv.get(k)).toBe("2026-12-04T00:00:00.000Z");
		});

		it("CLAIM_RELEASE deletes for the owner only", async () => {
			const kv = make();
			const k = key();
			await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "100"]);
			expect(await kv.eval(CLAIM_RELEASE, [k], ["b"])).toBe(0);
			expect(await kv.get(k)).not.toBeNull();
			expect(await kv.eval(CLAIM_RELEASE, [k], ["a"])).toBe(1);
			expect(await kv.get(k)).toBeNull();
			expect(await kv.eval(CLAIM_RELEASE, [k], ["a"])).toBe(0);
		});

		it("CLAIM_RENEW extends for the owner only and ignores a legacy value", async () => {
			const kv = make();
			const k = key();
			await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "100"]);
			expect(await kv.eval(CLAIM_RENEW, [k], ["b", "500"])).toBe(0);
			expect(await kv.ttl(k)).toBeLessThanOrEqual(100);
			expect(await kv.eval(CLAIM_RENEW, [k], ["a", "500"])).toBe(1);
			expect(await kv.ttl(k)).toBeGreaterThan(100);

			const legacy = key();
			await kv.set(legacy, "2026-12-04T00:00:00.000Z", 100);
			expect(await kv.eval(CLAIM_RENEW, [legacy], ["a", "500"])).toBe(0);
		});

		it.each([
			0, -1,
		])("set with EX %i is rejected and writes nothing", async (ttl) => {
			const kv = make();
			const k = key();
			await expect(kv.set(k, "v", ttl)).rejects.toThrow();
			expect(await kv.get(k)).toBeNull();
		});

		it.each([
			"0",
			"-1",
			"1.5",
			"abc",
		])("an invalid TTL %s on an already-owned claim is rejected and leaves it intact", async (ttl) => {
			const kv = make();
			const k = key();
			await kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), "100"]);
			await expect(
				kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), ttl]),
			).rejects.toThrow();
			await expect(kv.eval(CLAIM_RENEW, [k], ["a", ttl])).rejects.toThrow();
			expect(JSON.parse((await kv.get(k)) as string).runId).toBe("a");
			expect(await kv.ttl(k)).toBeGreaterThan(0);
		});

		it("SET_IF_HELD writes only while the lease key holds the token", async () => {
			const kv = make();
			const lease = key();
			const target = key();
			await kv.set(lease, "tok", 100);
			expect(
				await kv.eval(SET_IF_HELD, [lease, target], ["nope", "v", "100"]),
			).toBe(0);
			expect(await kv.get(target)).toBeNull();
			expect(
				await kv.eval(SET_IF_HELD, [lease, target], ["tok", "v", "100"]),
			).toBe(1);
			expect(await kv.get(target)).toBe("v");
			expect(await kv.ttl(target)).toBeGreaterThan(0);
		});

		it("INCR_WITH_TTL counts from one, keeps counting, and sets the TTL each time", async () => {
			const kv = make();
			const k = key();
			expect(await kv.eval(INCR_WITH_TTL, [k], ["100"])).toBe(1);
			expect(await kv.ttl(k)).toBeGreaterThan(0);
			expect(await kv.ttl(k)).toBeLessThanOrEqual(100);
			expect(await kv.eval(INCR_WITH_TTL, [k], ["500"])).toBe(2);
			expect(await kv.ttl(k)).toBeGreaterThan(100);
			expect(await kv.get(k)).toBe("2");
		});

		it.each([
			"01",
			"00",
			"+1",
			" 1",
			"-0",
		])("INCR_WITH_TTL refuses the non-canonical counter %j and leaves it", async (stored) => {
			const kv = make();
			const k = key();
			await kv.set(k, stored, 100);

			await expect(kv.eval(INCR_WITH_TTL, [k], ["100"])).rejects.toThrow();

			expect(await kv.get(k)).toBe(stored);
		});

		it("INCR_WITH_TTL refuses a stored value that is not an integer and leaves it", async () => {
			const kv = make();
			const k = key();
			await kv.set(k, "abc", 100);

			await expect(kv.eval(INCR_WITH_TTL, [k], ["100"])).rejects.toThrow();

			expect(await kv.get(k)).toBe("abc");
		});

		it.each([
			"0",
			"-1",
			"1.5",
			"abc",
			"4294967296",
			"99999999999999999999",
			"9223372036854775807",
		])("INCR_WITH_TTL rejects the TTL %s and leaves the counter alone", async (ttl) => {
			const kv = make();
			const k = key();
			await kv.eval(INCR_WITH_TTL, [k], ["100"]);
			await expect(kv.eval(INCR_WITH_TTL, [k], [ttl])).rejects.toThrow();
			expect(await kv.get(k)).toBe("1");
		});

		it("ZREM_IF_STALE removes a member only while its score is below the cutoff", async () => {
			const kv = make();
			const k = key();
			await kv.zadd(k, 100, "a");
			expect(await kv.eval(ZREM_IF_STALE, [k], ["a", "200"])).toBe(1);
			expect(await kv.zscore(k, "a")).toBeNull();

			await kv.zadd(k, 300, "a");
			expect(await kv.eval(ZREM_IF_STALE, [k], ["a", "200"])).toBe(0);
			expect(await kv.zscore(k, "a")).toBe("300");

			await kv.zadd(k, 200, "b");
			expect(await kv.eval(ZREM_IF_STALE, [k], ["b", "200"])).toBe(0);
			expect(await kv.eval(ZREM_IF_STALE, [k], ["missing", "200"])).toBe(0);
		});

		it("DEL_RECORD_IF_HELD clears the record, counter and index entry and bumps the generation only while the lock token matches", async () => {
			const kv = make();
			const [lock, record, counter, index, generation] = [
				key(),
				key(),
				key(),
				key(),
				key(),
			];
			const keys = [lock, record, counter, index, generation];
			await kv.set(lock, "tok", 100);
			await kv.set(record, "r", 100);
			await kv.set(counter, "2", 100);
			await kv.zadd(index, 1, "sb");
			await kv.zadd(index, 2, "other");

			expect(await kv.eval(DEL_RECORD_IF_HELD, keys, ["x", "sb"])).toBe(0);
			expect(await kv.get(record)).toBe("r");
			expect(await kv.get(counter)).toBe("2");
			expect(await kv.zscore(index, "sb")).toBe("1");
			expect(await kv.get(generation)).toBeNull();

			expect(await kv.eval(DEL_RECORD_IF_HELD, keys, ["tok", "sb"])).toBe(1);
			expect(await kv.get(record)).toBeNull();
			expect(await kv.get(counter)).toBeNull();
			expect(await kv.zscore(index, "sb")).toBeNull();
			expect(await kv.zscore(index, "other")).toBe("2");
			expect(await kv.get(generation)).toBe("1");
			expect(await kv.eval(DEL_RECORD_IF_HELD, keys, ["tok", "sb"])).toBe(1);
			expect(await kv.get(generation)).toBe("2");
		});

		it.each([
			"not-a-number",
			"01",
			"00",
			"-1",
			" 1",
			"+1",
			"1.5",
			"99999999999999999999",
		])("DEL_RECORD_IF_HELD repairs a corrupt generation (%s) before it deletes anything", async (corrupt) => {
			const kv = make();
			const [lock, record, counter, index, generation] = [
				key(),
				key(),
				key(),
				key(),
				key(),
			];
			await kv.set(lock, "tok", 100);
			await kv.set(record, "r", 100);
			await kv.set(counter, "2", 100);
			await kv.zadd(index, 1, "sb");
			await kv.set(generation, corrupt, 100);

			expect(
				await kv.eval(
					DEL_RECORD_IF_HELD,
					[lock, record, counter, index, generation],
					["tok", "sb"],
				),
			).toBe(1);

			expect(await kv.get(record)).toBeNull();
			expect(await kv.get(counter)).toBeNull();
			expect(await kv.zscore(index, "sb")).toBeNull();
			expect(await kv.get(generation)).toBe("1");
		});

		it("ZREM_IF_HELD removes the member only while the lock token matches", async () => {
			const kv = make();
			const [lock, index] = [key(), key()];
			await kv.set(lock, "tok", 100);
			await kv.zadd(index, 1, "sb");

			expect(await kv.eval(ZREM_IF_HELD, [lock, index], ["x", "sb"])).toBe(0);
			expect(await kv.zscore(index, "sb")).toBe("1");
			expect(await kv.eval(ZREM_IF_HELD, [lock, index], ["tok", "sb"])).toBe(1);
			expect(await kv.zscore(index, "sb")).toBeNull();
		});

		it("SEM_ACQUIRE admits up to the limit, drops expired permits and refreshes a held one", async () => {
			const kv = make();
			const k = key();
			expect(await kv.eval(SEM_ACQUIRE, [k], ["a", "1000", "500", "2"])).toBe(
				1,
			);
			expect(await kv.eval(SEM_ACQUIRE, [k], ["b", "1000", "500", "2"])).toBe(
				1,
			);
			expect(await kv.eval(SEM_ACQUIRE, [k], ["c", "1000", "500", "2"])).toBe(
				0,
			);
			expect(await kv.eval(SEM_ACQUIRE, [k], ["a", "1200", "500", "2"])).toBe(
				2,
			);
			expect(await kv.zscore(k, "a")).toBe("1700");
			expect(await kv.eval(SEM_ACQUIRE, [k], ["c", "1500", "500", "2"])).toBe(
				1,
			);
			expect(await kv.zscore(k, "b")).toBeNull();
			expect(await kv.eval(SEM_ACQUIRE, [k], ["d", "1500", "500", "2"])).toBe(
				0,
			);
		});

		it.each([
			["limit", ["a", "1000", "500", "0"]],
			["limit", ["a", "1000", "500", "1.5"]],
			["ttl", ["a", "1000", "0", "2"]],
			["now", ["a", "x", "500", "2"]],
		])("SEM_ACQUIRE rejects a bad %s %j and takes no permit", async (_name, args) => {
			const kv = make();
			const k = key();
			await expect(
				kv.eval(SEM_ACQUIRE, [k], args as string[]),
			).rejects.toThrow();
			expect(await kv.zscore(k, "a")).toBeNull();
		});

		it("DEL_IF_EQ deletes only on an exact match", async () => {
			const kv = make();
			const k = key();
			await kv.set(k, "tok", 100);
			expect(await kv.eval(DEL_IF_EQ, [k], ["other"])).toBe(0);
			expect(await kv.get(k)).toBe("tok");
			expect(await kv.eval(DEL_IF_EQ, [k], ["tok"])).toBe(1);
			expect(await kv.get(k)).toBeNull();
		});

		it("EXPIRE_IF_EQ extends only on an exact match", async () => {
			const kv = make();
			const k = key();
			await kv.set(k, "tok", 100);
			expect(await kv.eval(EXPIRE_IF_EQ, [k], ["other", "500"])).toBe(0);
			expect(await kv.ttl(k)).toBeLessThanOrEqual(100);
			expect(await kv.eval(EXPIRE_IF_EQ, [k], ["tok", "500"])).toBe(1);
			expect(await kv.ttl(k)).toBeGreaterThan(100);
		});

		it.each([
			"0",
			"-1",
		])("EXPIRE_IF_EQ with %s on a held key deletes it, as Redis does", async (ttl) => {
			const kv = make();
			const k = key();
			await kv.set(k, "tok", 100);
			expect(await kv.eval(EXPIRE_IF_EQ, [k], ["tok", ttl])).toBe(1);
			expect(await kv.get(k)).toBeNull();
		});

		it("EXPIRE_IF_EQ rejects a non-integer TTL on a held key", async () => {
			const kv = make();
			const k = key();
			await kv.set(k, "tok", 100);
			await expect(
				kv.eval(EXPIRE_IF_EQ, [k], ["tok", "1.5"]),
			).rejects.toThrow();
			expect(await kv.get(k)).toBe("tok");
		});

		it.each([
			"1.5",
			"0",
			"-3",
			"abc",
		])("rejects the TTL %s the way Redis does", async (ttl) => {
			const kv = make();
			const k = key();
			await expect(
				kv.eval(CLAIM_ACQUIRE, [k], ["a", claim("a"), ttl]),
			).rejects.toThrow();
			expect(await kv.get(k)).toBeNull();
		});
	});
});
