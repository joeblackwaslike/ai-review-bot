import { Redis } from "@upstash/redis";
import { INCR_WITH_TTL } from "./kv-scripts.js";

/** The minimal Redis surface the feedback store needs. Score bounds accept numbers or the
 * Redis tokens "-inf"/"+inf"/"(123" (exclusive). Values are opaque strings (callers JSON-encode). */
export interface KvClient {
	zadd(key: string, score: number, member: string): Promise<unknown>;
	/** Members in score order, ties in lexicographic order as Redis does. `limit` returns only the first that many. */
	zrangebyscore(
		key: string,
		min: number | string,
		max: number | string,
		limit?: number,
	): Promise<string[]>;
	zremrangebyscore(
		key: string,
		min: number | string,
		max: number | string,
	): Promise<number>;
	zrem(key: string, member: string): Promise<number>;
	/** Atomic counter: adds one, returns the new value, and refreshes the TTL. */
	incr(key: string, ttlSeconds: number): Promise<number>;
	set(key: string, value: string, ttlSeconds?: number): Promise<unknown>;
	/** Atomic claim: set key to value only if it does not already exist, with a TTL.
	 * Returns true if the key was set (claim acquired), false if it already existed. */
	setNx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
	get(key: string): Promise<string | null>;
	del(...keys: string[]): Promise<unknown>;
	/** Runs a Lua script atomically (Redis EVAL). Scripts live in `kv-scripts.ts`. */
	eval(script: string, keys: string[], args: string[]): Promise<unknown>;
	lpush(key: string, value: string): Promise<unknown>;
	/** Read a range of a list without consuming it. The corpus drain relies on
	 * this being non-destructive: every corpus write is keyed, so re-reading the
	 * same events is a no-op, whereas popping them would lose any event whose
	 * insert failed. */
	lrange(key: string, start: number, stop: number): Promise<string[]>;
}

export function createUpstashKv(): KvClient {
	const url = process.env.KV_REST_API_URL;
	const token = process.env.KV_REST_API_TOKEN;
	if (!url || !token) {
		throw new Error(
			"KV_REST_API_URL and KV_REST_API_TOKEN are required when FEEDBACK_ENABLED=true",
		);
	}
	// automaticDeserialization:false keeps values as the raw strings we JSON-encode.
	const redis = new Redis({ url, token, automaticDeserialization: false });
	return {
		zadd: (key, score, member) => redis.zadd(key, { score, member }),
		// zrange with byScore:true requires the narrow token union to hit the byScore overload.
		zrangebyscore: (key, min, max, limit) =>
			redis.zrange(
				key,
				min as number | `(${number}` | "-inf" | "+inf",
				max as number | `(${number}` | "-inf" | "+inf",
				limit === undefined
					? { byScore: true }
					: { byScore: true, offset: 0, count: limit },
			) as Promise<string[]>,
		zremrangebyscore: (key, min, max) =>
			redis.zremrangebyscore(
				key,
				min as number | `(${number}` | "-inf" | "+inf",
				max as number | `(${number}` | "-inf" | "+inf",
			),
		zrem: (key, member) => redis.zrem(key, member),
		incr: async (key, ttlSeconds) =>
			(await redis.eval(INCR_WITH_TTL, [key], [String(ttlSeconds)])) as number,
		set: (key, value, ttlSeconds) =>
			ttlSeconds === undefined
				? redis.set(key, value)
				: redis.set(key, value, { ex: ttlSeconds }),
		setNx: async (key, value, ttlSeconds) => {
			// Upstash returns "OK" when the key was set and null when NX failed
			// (already exists). Anything else is unexpected (API/version drift); we
			// still treat it as "not acquired" but log it so a silent block on a
			// surprise value is diagnosable rather than mistaken for a normal claim.
			const result = await redis.set(key, value, { nx: true, ex: ttlSeconds });
			if (result !== "OK" && result !== null) {
				console.warn("setNx: unexpected result from redis.set", { result });
			}
			return result === "OK";
		},
		get: (key) => redis.get<string>(key),
		del: (...keys) => redis.del(...keys),
		eval: (script, keys, args) => redis.eval(script, keys, args),
		lpush: (key, value) => redis.lpush(key, value),
		lrange: async (key, start, stop) => {
			const items = await redis.lrange<unknown>(key, start, stop);
			// Upstash deserializes JSON values automatically; callers here expect
			// the raw string they wrote, so re-encode anything that came back as
			// an object rather than letting a parse fail downstream.
			return items.map((item) =>
				typeof item === "string" ? item : JSON.stringify(item),
			);
		},
	};
}
