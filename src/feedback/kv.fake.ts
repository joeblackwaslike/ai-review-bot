import type { KvClient } from "./kv.js";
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

export interface FakeScriptOps {
	get(key: string): string | null;
	set(key: string, value: string, ttlSeconds: number): void;
	del(key: string): number;
	expire(key: string, ttlSeconds: number): number;
	zscore(key: string, member: string): number | null;
	zrem(key: string, member: string): number;
	zadd(key: string, score: number, member: string): void;
	zcard(key: string): number;
	zremrangebyscoreUpTo(key: string, max: number): number;
}

function assertTtl(ttlSeconds: number): void {
	if (!Number.isInteger(ttlSeconds) || ttlSeconds <= 0)
		throw new Error("ERR invalid expire time: TTL must be a positive integer");
}

function assertScriptTtl(arg: string | undefined): void {
	if (!/^[1-9]\d*$/.test(arg ?? "")) throw new Error("ERR invalid TTL");
}

function claimOwnedBy(raw: string | null, runId: string): boolean {
	if (raw === null) return false;
	try {
		const parsed: unknown = JSON.parse(raw);
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			(parsed as { runId?: unknown }).runId === runId
		);
	} catch {
		return false;
	}
}

function incrChecked(ops: FakeScriptOps, key: string, ttlSeconds: number) {
	const stored = ops.get(key);
	if (stored !== null && !/^(0|-?[1-9]\d*)$/.test(stored))
		throw new Error("ERR value is not an integer or out of range");
	const next = Number(stored ?? 0) + 1;
	ops.set(key, String(next), ttlSeconds);
	return next;
}

/** Mirrors the first step of DEL_RECORD_IF_HELD: a corrupt generation is overwritten with 0 before anything is deleted, so the validated INCR emulation that follows cannot fail halfway. */
function repairGeneration(ops: FakeScriptOps, key: string) {
	const stored = ops.get(key);
	if (stored !== null && !/^(0|[1-9]\d{0,9})$/.test(stored))
		ops.set(key, "0", 604_800);
}

/** Interprets the scripts in `kv-scripts.ts` in JS, so tests exercise the same
 * compare-and-act semantics the Lua gives Redis. */
export function runFakeScript(
	ops: FakeScriptOps,
	script: string,
	keys: string[],
	args: string[],
): number {
	const [key = "", target = ""] = keys;
	switch (script) {
		case CLAIM_ACQUIRE: {
			assertScriptTtl(args[2]);
			const current = ops.get(key);
			if (current === null) {
				ops.set(key, args[1] ?? "", Number(args[2]));
				return 1;
			}
			if (!claimOwnedBy(current, args[0] ?? "")) return 0;
			return ops.expire(key, Number(args[2]));
		}
		case CLAIM_RELEASE: {
			return claimOwnedBy(ops.get(key), args[0] ?? "") ? ops.del(key) : 0;
		}
		case CLAIM_RENEW: {
			assertScriptTtl(args[1]);
			return claimOwnedBy(ops.get(key), args[0] ?? "")
				? ops.expire(key, Number(args[1]))
				: 0;
		}
		case DEL_RECORD_IF_HELD: {
			if (ops.get(key) !== args[0]) return 0;
			const generation = keys[4] ?? "";
			repairGeneration(ops, generation);
			ops.del(keys[1] ?? "");
			ops.del(keys[2] ?? "");
			ops.zrem(keys[3] ?? "", args[1] ?? "");
			incrChecked(ops, generation, 604_800);
			return 1;
		}
		case ZREM_IF_HELD: {
			return ops.get(key) === args[0]
				? ops.zrem(keys[1] ?? "", args[1] ?? "")
				: 0;
		}
		case DEL_IF_EQ: {
			return ops.get(key) === args[0] ? ops.del(key) : 0;
		}
		case EXPIRE_IF_EQ: {
			return ops.get(key) === args[0] ? ops.expire(key, Number(args[1])) : 0;
		}
		case ZREM_IF_STALE: {
			const score = ops.zscore(key, args[0] ?? "");
			return score !== null && score < Number(args[1])
				? ops.zrem(key, args[0] ?? "")
				: 0;
		}
		case INCR_WITH_TTL: {
			assertScriptTtl(args[0]);
			if (Number(args[0]) > 4_294_967_295) throw new Error("ERR invalid TTL");
			return incrChecked(ops, key, Number(args[0]));
		}
		case SEM_ACQUIRE: {
			const [holder = "", now = "", ttl = "", limit = ""] = args;
			if (!/^\d+$/.test(now) || now.length > 15)
				throw new Error("ERR invalid now");
			if (!/^[1-9]\d*$/.test(ttl) || ttl.length > 15)
				throw new Error("ERR invalid TTL");
			if (!/^[1-9]\d*$/.test(limit) || limit.length > 9)
				throw new Error("ERR invalid limit");
			ops.zremrangebyscoreUpTo(key, Number(now));
			const expiry = Number(now) + Number(ttl);
			const held = ops.zscore(key, holder) !== null;
			if (!held && ops.zcard(key) >= Number(limit)) return 0;
			ops.zadd(key, expiry, holder);
			return held ? 2 : 1;
		}
		case SET_IF_HELD: {
			if (ops.get(key) !== args[0]) return 0;
			ops.set(target, args[1] ?? "", Number(args[2]));
			return 1;
		}
		default: {
			throw new Error("fake kv: unknown script");
		}
	}
}

/** Parse a Redis score bound: number, "-inf"/"+inf", or exclusive "(123". */
function parseBound(v: number | string): { value: number; exclusive: boolean } {
	if (typeof v === "number") return { value: v, exclusive: false };
	if (v === "-inf")
		return { value: Number.NEGATIVE_INFINITY, exclusive: false };
	if (v === "+inf")
		return { value: Number.POSITIVE_INFINITY, exclusive: false };
	if (v.startsWith("(")) return { value: Number(v.slice(1)), exclusive: true };
	return { value: Number(v), exclusive: false };
}

export interface FakeKv extends KvClient {
	/** Redis TTL semantics: seconds left, -1 with no expiry, -2 when absent. */
	_ttlSeconds(key: string): number;
	_dump(): {
		expiries: Map<string, number>;
		strings: Map<string, string>;
		zsets: Map<string, Map<string, number>>;
		lists: Map<string, string[]>;
	};
}

export function createFakeKv(): FakeKv {
	const strings = new Map<string, string>();
	const zsets = new Map<string, Map<string, number>>();
	const lists = new Map<string, string[]>();
	// Per-key expiry (epoch ms) so the fake honors ttlSeconds the way Upstash's
	// `ex` does — claims auto-expire as a stale-lock backstop. Lazily evaluated on
	// access (no timers); tests drive it with vi.useFakeTimers + advanceTimersByTime.
	const expiries = new Map<string, number>();

	function purgeIfExpired(key: string): void {
		const exp = expiries.get(key);
		if (exp !== undefined && Date.now() >= exp) {
			strings.delete(key);
			expiries.delete(key);
		}
	}

	function inRange(
		score: number,
		min: number | string,
		max: number | string,
	): boolean {
		const lo = parseBound(min);
		const hi = parseBound(max);
		const aboveLo = lo.exclusive ? score > lo.value : score >= lo.value;
		const belowHi = hi.exclusive ? score < hi.value : score <= hi.value;
		return aboveLo && belowHi;
	}

	const scriptOps: FakeScriptOps = {
		zscore: (key, member) => zsets.get(key)?.get(member) ?? null,
		zrem: (key, member) => (zsets.get(key)?.delete(member) ? 1 : 0),
		zadd(key, score, member) {
			const z = zsets.get(key) ?? new Map<string, number>();
			zsets.set(key, z);
			z.set(member, score);
		},
		zcard: (key) => zsets.get(key)?.size ?? 0,
		zremrangebyscoreUpTo(key, max) {
			let removed = 0;
			for (const [member, score] of zsets.get(key) ?? [])
				if (score <= max) {
					zsets.get(key)?.delete(member);
					removed++;
				}
			return removed;
		},
		get(key) {
			purgeIfExpired(key);
			return strings.get(key) ?? null;
		},
		set(key, value, ttlSeconds) {
			assertTtl(ttlSeconds);
			strings.set(key, value);
			expiries.set(key, Date.now() + ttlSeconds * 1000);
		},
		del(key) {
			const existed = strings.delete(key);
			expiries.delete(key);
			return existed ? 1 : 0;
		},
		expire(key, ttlSeconds) {
			if (!Number.isInteger(ttlSeconds))
				throw new Error("ERR value is not an integer or out of range");
			if (!strings.has(key)) return 0;
			if (ttlSeconds <= 0) {
				strings.delete(key);
				expiries.delete(key);
				return 1;
			}
			expiries.set(key, Date.now() + ttlSeconds * 1000);
			return 1;
		},
	};

	return {
		async eval(script, keys, args) {
			return runFakeScript(scriptOps, script, keys, args);
		},
		async zadd(key, score, member) {
			let z = zsets.get(key);
			if (!z) {
				z = new Map();
				zsets.set(key, z);
			}
			z.set(member, score);
		},
		async zrangebyscore(key, min, max, limit) {
			const z = zsets.get(key) ?? new Map<string, number>();
			const ordered = [...z.entries()]
				.filter(([, s]) => inRange(s, min, max))
				.sort(
					(a, b) =>
						a[1] - b[1] || Buffer.compare(Buffer.from(a[0]), Buffer.from(b[0])),
				)
				.map(([m]) => m);
			return limit === undefined ? ordered : ordered.slice(0, limit);
		},
		async zremrangebyscore(key, min, max) {
			const z = zsets.get(key);
			if (!z) return 0;
			let n = 0;
			for (const [m, s] of z.entries()) {
				if (inRange(s, min, max)) {
					z.delete(m);
					n++;
				}
			}
			return n;
		},
		async zrem(key, member) {
			return zsets.get(key)?.delete(member) ? 1 : 0;
		},
		async incr(key, ttlSeconds) {
			return runFakeScript(
				scriptOps,
				INCR_WITH_TTL,
				[key],
				[String(ttlSeconds)],
			);
		},
		async set(key, value, ttlSeconds) {
			if (ttlSeconds !== undefined) assertTtl(ttlSeconds);
			strings.set(key, value);
			if (ttlSeconds !== undefined)
				expiries.set(key, Date.now() + ttlSeconds * 1000);
			else expiries.delete(key);
		},
		async setNx(key, value, ttlSeconds) {
			assertTtl(ttlSeconds);
			// Mirror Upstash SET NX EX: only set when absent (or expired), and stamp
			// the TTL so the claim auto-expires as a stale-lock backstop.
			purgeIfExpired(key);
			if (strings.has(key)) return false;
			strings.set(key, value);
			expiries.set(key, Date.now() + ttlSeconds * 1000);
			return true;
		},
		async get(key) {
			purgeIfExpired(key);
			return strings.has(key) ? (strings.get(key) as string) : null;
		},
		async del(...keys) {
			for (const k of keys) {
				strings.delete(k);
				expiries.delete(k);
			}
		},
		async lpush(key, value) {
			const l = lists.get(key) ?? [];
			l.unshift(value);
			lists.set(key, l);
		},
		async lrange(key, start, stop) {
			const l = lists.get(key) ?? [];
			// Redis `stop` is inclusive and may be negative (-1 = last element).
			const end = stop < 0 ? l.length + stop + 1 : stop + 1;
			return l.slice(start, end);
		},
		_ttlSeconds(key) {
			purgeIfExpired(key);
			if (!strings.has(key)) return -2;
			const exp = expiries.get(key);
			return exp === undefined ? -1 : Math.ceil((exp - Date.now()) / 1000);
		},
		_dump() {
			return { expiries, strings, zsets, lists };
		},
	};
}
