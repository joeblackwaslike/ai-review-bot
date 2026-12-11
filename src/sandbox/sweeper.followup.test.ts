import { afterEach, describe, expect, it, vi } from "vitest";
import { DEL_RECORD_IF_HELD, SET_IF_HELD } from "../feedback/kv-scripts.js";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import type { SandboxEvent } from "./backend.js";
import { SandboxBusyError } from "./backend.js";
import {
	lockKey,
	SBX_INDEX,
	sbxKey,
	sweepFailKey,
	sweepGenKey,
} from "./sbx-state.js";
import { type SweepDeps, sweep, sweepRequest } from "./sweeper.js";

const MIN = 60_000;

afterEach(() => {
	vi.useRealTimers();
});
type Harness = ReturnType<typeof createHarness>;

const deps = (
	harness: Harness,
	overrides: Partial<SweepDeps> = {},
): SweepDeps => ({
	kv: harness.kv,
	client: harness.client,
	clock: harness.deps.clock,
	root: harness.deps.root,
	idleMs: 10 * MIN,
	maxSessionAgeMs: 24 * 60 * MIN,
	...(harness.deps.emit === undefined ? {} : { emit: harness.deps.emit }),
	...overrides,
});

async function idleSandbox(harness: Harness, repoId: number) {
	const slot = await harness.backend.acquireSlot(
		runInput(`r${repoId}`, repoId),
	);
	await harness.backend.releaseSlot(slot);
	return slot.sandbox;
}

const counter = async (harness: Harness, name: string) =>
	Number((await harness.kv.get(sweepFailKey(name))) ?? 0);

describe("forceStop reads the record", () => {
	it("a KV error while reading it is a failure, not a missing record", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		const name = slot.sandbox;
		harness.time.now += 20 * MIN;
		harness.client.failListCommands(new Error("ps failed"));
		await harness.kv.set(sweepFailKey(name), "2");
		const get = harness.kv.get.bind(harness.kv);
		let reads = 0;
		harness.kv.get = async (key) => {
			if (key === sbxKey(name) && ++reads === 2) throw new Error("kv down");
			return get(key);
		};

		const result = await sweep(deps(harness));

		expect(reads).toBeGreaterThanOrEqual(2);
		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
		expect(await get(sbxKey(name))).not.toBeNull();
	});
});

describe("a sandbox blocked by a lock", () => {
	async function blocked(harness: Harness) {
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.setNx(lockKey(name), "someone-else", 120);
		return name;
	}

	it("counts when its record is corrupt", async () => {
		const harness = createHarness();
		const name = await blocked(harness);
		await harness.kv.set(sbxKey(name), "{broken");

		await sweep(deps(harness));

		expect(await counter(harness, name)).toBe(1);
	});

	it("does not count, and says so, when the KV read fails", async () => {
		const harness = createHarness();
		const name = await blocked(harness);
		const get = harness.kv.get.bind(harness.kv);
		harness.kv.get = async (key) => {
			if (key === sbxKey(name)) throw new Error("kv down");
			return get(key);
		};

		await sweep(deps(harness));

		expect(await counter(harness, name)).toBe(0);
		expect(harness.events).toContainEqual({
			type: "sandbox_sweep_failed",
			sandbox: name,
			errorName: "Error",
			message: "kv down",
		});
	});
});

describe("a force-stop that times out", () => {
	it("keeps the lock until it expires, so an admission is turned away", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sweepFailKey(name), "2");
		const client = {
			...harness.client,
			listCommands: async () => {
				throw new Error("ps down");
			},
			stop: async () => {
				await new Promise(() => {});
			},
		};

		const result = await sweep(
			deps(harness, { client, perSandboxTimeoutMs: 20 }),
		);

		expect(result.stopped).toEqual([]);
		expect(await harness.kv.get(lockKey(name))).not.toBeNull();
		await expect(
			harness.backend.acquireSlot(runInput("r9", 1)),
		).rejects.toBeInstanceOf(SandboxBusyError);

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 3 * MIN);
		harness.time.now += 6 * MIN;
		const admitted = await harness.backend.acquireSlot(runInput("r9", 1));

		expect(admitted.sandbox).toBe(name);
	});
});

describe("index fairness", () => {
	it("moves failing sandboxes to the back so the others are examined within two passes", async () => {
		const harness = createHarness();
		const bad: string[] = [];
		for (const repoId of [1, 2, 3])
			bad.push(await idleSandbox(harness, repoId));
		const good = await idleSandbox(harness, 4);
		for (const name of bad) await harness.kv.set(sbxKey(name), "{broken");
		const run = () => sweep(deps(harness, { maxSandboxesPerPass: 2 }));

		harness.time.now += 20 * MIN;
		const first = await run();
		harness.time.now += 5 * MIN;
		const second = await run();

		expect(first.failed.map((f) => f.sandbox)).toEqual(["rb-1", "rb-2"]);
		expect(second.stopped).toEqual([good]);
	});

	it("moves blocked sandboxes to the back too", async () => {
		const harness = createHarness();
		const a = await idleSandbox(harness, 1);
		const b = await idleSandbox(harness, 2);
		const c = await idleSandbox(harness, 3);
		harness.time.now += 20 * MIN;
		await harness.kv.setNx(lockKey(a), "someone-else", 120);
		await harness.kv.setNx(lockKey(b), "someone-else", 120);
		const run = () => sweep(deps(harness, { maxSandboxesPerPass: 2 }));

		await run();
		harness.time.now += 5 * MIN;
		const second = await run();

		expect(second.stopped).toEqual([c]);
	});
});

describe("sweep review round", () => {
	const lockHeld = (harness: Harness, name: string) =>
		harness.kv.setNx(`lock:sbx:${name}`, "someone", 120);

	async function idleBlocked(harness: Harness) {
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.releaseSlot(slot);
		harness.time.now += 20 * MIN;
		await lockHeld(harness, slot.sandbox);
		return slot.sandbox;
	}

	it("reports a KV error while checking a lock-blocked sandbox as failed", async () => {
		const harness = createHarness();
		const name = await idleBlocked(harness);
		const get = harness.kv.get.bind(harness.kv);
		harness.kv.get = async (key) => {
			if (key === `sbx:${name}`) throw new Error("kv read down");
			return get(key);
		};

		const result = await sweep(deps(harness));

		expect(result.failed).toEqual([
			{ sandbox: name, errorName: "Error", message: "kv read down" },
		]);
	});

	it("reports a counter error on the lock-blocked path as failed", async () => {
		const harness = createHarness();
		const name = await idleBlocked(harness);
		harness.kv.incr = async () => {
			throw new Error("counter down");
		};

		const result = await sweep(deps(harness));

		expect(result.failed).toEqual([
			{ sandbox: name, errorName: "Error", message: "counter down" },
		]);
	});

	it("reports a force-stop error on the lock-blocked path as failed", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.releaseSlot(slot);
		harness.time.now += 20 * MIN;
		const setNx = harness.kv.setNx.bind(harness.kv);
		let contended = false;
		harness.kv.setNx = async (...args) => {
			if (!contended) {
				contended = true;
				return false;
			}
			return setNx(...args);
		};
		const client = {
			...harness.client,
			stop: async () => {
				throw new Error("stop refused");
			},
		};

		const result = await sweep(
			deps(harness, { client, maxConsecutiveFailures: 1 }),
		);

		expect(result.failed).toEqual([
			{ sandbox: slot.sandbox, errorName: "Error", message: "stop refused" },
		]);
	});

	it("reads only the oldest entries of the index, up to the cap", async () => {
		const harness = createHarness();
		for (let i = 0; i < 5; i++) await harness.kv.zadd(SBX_INDEX, i, `rb-${i}`);
		const seen: (number | undefined)[] = [];
		const read = harness.kv.zrangebyscore.bind(harness.kv);
		harness.kv.zrangebyscore = async (key, min, max, limit) => {
			if (key === SBX_INDEX) seen.push(limit);
			return read(key, min, max, limit);
		};

		await sweep(deps(harness, { maxSandboxesPerPass: 2 }));

		expect(seen).toEqual([2]);
	});

	it("times out a hung index read and rejects the pass", async () => {
		const harness = createHarness();
		harness.kv.zrangebyscore = () => new Promise(() => {});

		await expect(
			sweep(deps(harness, { perSandboxTimeoutMs: 20 })),
		).rejects.toThrow("timed out");
	});
});

describe("every per-sandbox step is bounded", () => {
	const hang = () => new Promise<never>(() => {});
	const PASS_MS = 2000;

	async function runBounded(harness: Harness, overrides: Partial<SweepDeps>) {
		const before = Date.now();
		const result = await sweep(
			deps(harness, { perSandboxTimeoutMs: 20, ...overrides }),
		);
		expect(Date.now() - before).toBeLessThan(PASS_MS);
		return result;
	}

	async function heldIdle(harness: Harness) {
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		return name;
	}

	it("a hung counter reset on a kept sandbox is reported as failed", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		const del = harness.kv.del.bind(harness.kv);
		harness.kv.del = (...keys) =>
			keys.includes(sweepFailKey(name)) ? hang() : del(...keys);

		const result = await runBounded(harness, {});

		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
	});

	it("a hung counter bump on the lock-blocked path is reported as failed", async () => {
		const harness = createHarness();
		const name = await heldIdle(harness);
		await harness.kv.setNx(lockKey(name), "someone", 120);
		harness.kv.incr = hang;

		const result = await runBounded(harness, {});

		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
	});

	it("a hung force-stop preflight is reported as failed", async () => {
		const harness = createHarness();
		const name = await heldIdle(harness);
		const setNx = harness.kv.setNx.bind(harness.kv);
		let contended = false;
		harness.kv.setNx = async (...args) => {
			if (!contended) {
				contended = true;
				return false;
			}
			return setNx(...args);
		};
		const read = harness.kv.zrangebyscore.bind(harness.kv);
		let jobReads = 0;
		harness.kv.zrangebyscore = (key, ...rest) => {
			if (!key.startsWith("jobs:")) return read(key, ...rest);
			jobReads += 1;
			return jobReads === 1 ? Promise.resolve([]) : hang();
		};

		const result = await runBounded(harness, { maxConsecutiveFailures: 1 });

		expect(jobReads).toBe(2);
		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
	});

	it("a hung index move on the lock-blocked path is reported as failed", async () => {
		const harness = createHarness();
		const name = await heldIdle(harness);
		await harness.kv.setNx(lockKey(name), "someone", 120);
		const zadd = harness.kv.zadd.bind(harness.kv);
		harness.kv.zadd = (key, ...rest) =>
			key === SBX_INDEX ? hang() : zadd(key, ...rest);

		const result = await runBounded(harness, {});

		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
	});

	it.each([
		[
			"index move",
			(h: Harness) => {
				const zadd = h.kv.zadd.bind(h.kv);
				h.kv.zadd = (key, ...rest) =>
					key === SBX_INDEX ? hang() : zadd(key, ...rest);
			},
		],
		[
			"counter bump",
			(h: Harness) => {
				h.kv.incr = hang;
			},
		],
		[
			"event sink",
			(h: Harness) => {
				h.deps.emit = hang;
			},
		],
	])("a hung %s while recovering from a failed sweep does not stall the pass", async (_name, hangStep) => {
		const harness = createHarness();
		const first = await idleSandbox(harness, 1);
		const second = await idleSandbox(harness, 2);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(first), "{broken");
		hangStep(harness);

		const result = await runBounded(harness, {
			...(harness.deps.emit === undefined ? {} : { emit: harness.deps.emit }),
		});

		expect(result.failed.map((f) => f.sandbox)).toContain(first);
		expect([
			...result.stopped,
			...result.failed.map((f) => f.sandbox),
		]).toContain(second);
	});
});

describe("a sandbox draining after a cancel", () => {
	async function cancelled(harness: Harness) {
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		const job = await harness.backend.startJob(slot, jobInput("r1", 1));
		await harness.backend.cancelJob(job);
		return slot.sandbox;
	}

	it("is rotated at once when no other run is live", async () => {
		const harness = createHarness();
		const name = await cancelled(harness);

		const result = await sweep(deps(harness));

		expect(result.stopped).toEqual([name]);
		expect(harness.client.stopCalls()).toEqual([name]);
	});

	it("is kept while another run has a live job", async () => {
		const harness = createHarness();
		const first = await harness.backend.acquireSlot(runInput("r1", 1));
		const second = await harness.backend.acquireSlot(runInput("r2", 1));
		const job = await harness.backend.startJob(first, jobInput("r1", 1));
		await harness.backend.startJob(second, jobInput("r2", 1));
		await harness.backend.cancelJob(job);

		const result = await sweep(deps(harness));

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
	});
});

describe("review round four", () => {
	it("keeps both messages when the recovery count also fails", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(name), "{broken");
		harness.kv.incr = async () => {
			throw new Error("counter down");
		};

		const result = await sweep(deps(harness));

		expect(result.failed).toHaveLength(1);
		expect(result.failed[0]?.message).toContain("corrupt");
		expect(result.failed[0]?.message).toContain(
			"recovery failed: counter down",
		);
	});

	it("does not let a force-stop that finishes after the timeout change the result", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		const setNx = harness.kv.setNx.bind(harness.kv);
		let contended = false;
		harness.kv.setNx = async (...args) => {
			if (!contended) {
				contended = true;
				return false;
			}
			return setNx(...args);
		};
		const read = harness.kv.zrangebyscore.bind(harness.kv);
		let jobReads = 0;
		harness.kv.zrangebyscore = async (key, ...rest) => {
			if (key.startsWith("jobs:") && ++jobReads === 2)
				await new Promise((resolve) => setTimeout(resolve, 80));
			return read(key, ...rest);
		};

		const result = await sweep(
			deps(harness, { perSandboxTimeoutMs: 20, maxConsecutiveFailures: 1 }),
		);
		await new Promise((resolve) => setTimeout(resolve, 250));

		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([name]);
	});

	it("counts a lock-blocked draining sandbox that is not idle yet", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		const job = await harness.backend.startJob(slot, jobInput("r1", 1));
		await harness.backend.cancelJob(job);
		await harness.kv.setNx(lockKey(slot.sandbox), "someone", 120);

		await sweep(deps(harness));

		expect(await counter(harness, slot.sandbox)).toBe(1);
	});

	it("does not count a lock-blocked running sandbox that is not idle yet", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		await harness.kv.setNx(lockKey(name), "someone", 120);

		await sweep(deps(harness));

		expect(await counter(harness, name)).toBe(0);
	});

	it("caps the combined failure message at 200 characters", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(name), "{broken");
		harness.kv.incr = async () => {
			throw new Error("x".repeat(500));
		};

		const result = await sweep(deps(harness));

		expect(result.failed[0]?.message.length).toBeLessThanOrEqual(200);
		expect(result.failed[0]?.message).toContain("recovery failed: xxx");
	});

	it("does not delete a record another admission wrote after the lock was taken over", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		const setNx = harness.kv.setNx.bind(harness.kv);
		let contended = false;
		harness.kv.setNx = async (...args) => {
			if (!contended) {
				contended = true;
				return false;
			}
			return setNx(...args);
		};
		const get = harness.kv.get.bind(harness.kv);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let sbxReads = 0;
		harness.kv.get = async (key) => {
			const value = await get(key);
			if (key === sbxKey(name) && ++sbxReads === 2) await gate;
			return value;
		};

		const result = await sweep(
			deps(harness, { perSandboxTimeoutMs: 20, maxConsecutiveFailures: 1 }),
		);
		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 3 * MIN);
		await harness.backend.acquireSlot(runInput("r9", 1));
		const written = await get(sbxKey(name));
		release();
		await new Promise((resolve) => setTimeout(resolve, 150));

		expect(written).not.toBeNull();
		expect(await get(sbxKey(name))).toBe(written);
		expect(await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual([
			name,
		]);
	});

	it("strips ANSI and newlines from a failure message everywhere it appears", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(name), "{broken");
		harness.kv.incr = async () => {
			throw new Error("a\u001b[31mred\u001b[0m\nline\u0007two");
		};
		const events: SandboxEvent[] = [];

		const result = await sweep(
			deps(harness, { emit: (e) => void events.push(e) }),
		);

		const text = JSON.stringify([result, events]);
		expect(text).not.toContain("\\u001b");
		expect(text).not.toContain("\\n");
		expect(text).not.toContain("\\u0007");
		expect(result.failed[0]?.message).toContain("recovery failed: ared line");
	});

	it("emits an event and returns false when the final clear lost the lock", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(name), "{broken");
		await harness.kv.set(sweepFailKey(name), "2");
		const evalScript = harness.kv.eval.bind(harness.kv);
		harness.kv.eval = async (script, keys, args) => {
			if (script === DEL_RECORD_IF_HELD) return 0;
			return evalScript(script, keys, args);
		};
		const events: SandboxEvent[] = [];

		const result = await sweep(
			deps(harness, { emit: (e) => void events.push(e) }),
		);

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([name]);
		expect(events).toContainEqual({
			type: "sandbox_force_stop_cleanup_lost",
			sandbox: name,
			detail: expect.stringContaining("lock was lost"),
		});
	});

	it("reports a stopped session whose cleanup lost the lock as failed, so the endpoint answers 500", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		const setNx = harness.kv.setNx.bind(harness.kv);
		let contended = false;
		harness.kv.setNx = async (...args) => {
			if (!contended) {
				contended = true;
				return false;
			}
			return setNx(...args);
		};
		const evalScript = harness.kv.eval.bind(harness.kv);
		harness.kv.eval = async (script, keys, args) =>
			script === DEL_RECORD_IF_HELD ? 0 : evalScript(script, keys, args);

		const answer = await sweepRequest({
			authorization: "Bearer cron",
			secret: "cron",
			buildDeps: () => deps(harness, { maxConsecutiveFailures: 1 }),
		});

		expect(harness.client.stopCalls()).toEqual([name]);
		expect(answer.status).toBe(500);
		expect(answer.body).toMatchObject({
			stopped: [],
			failed: [{ sandbox: name, errorName: "ForceStopCleanupLostError" }],
		});
	});

	it("does not remove the index entry of a new lifecycle after the lock was taken over", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		const evalScript = harness.kv.eval.bind(harness.kv);
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let writes = 0;
		harness.kv.eval = async (script, keys, args) => {
			const result = await evalScript(script, keys, args);
			if (script === SET_IF_HELD && ++writes === 2) await gate;
			return result;
		};

		const result = await sweep(deps(harness, { perSandboxTimeoutMs: 20 }));
		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 3 * MIN);
		await harness.backend.acquireSlot(runInput("r9", 1));
		release();
		await new Promise((resolve) => setTimeout(resolve, 150));

		expect(await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual([
			name,
		]);
	});

	it("does not count a late increment from the previous lifecycle toward the next one", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(name), "{broken");
		await harness.kv.set(sweepFailKey(name), "2");
		expect((await sweep(deps(harness))).stopped).toEqual([name]);
		await harness.kv.incr(sweepFailKey(name), 3600);
		await harness.kv.incr(sweepFailKey(name), 3600);

		const again = await harness.backend.acquireSlot(runInput("r2", 1));
		await harness.backend.releaseSlot(again);
		const next = again.sandbox;
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(next), "{broken");
		const result = await sweep(deps(harness));

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([name]);
		expect(result.failed.map((f) => f.sandbox)).toEqual([next]);
	});

	it("counts a stale sweep's failure in the generation it started in", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(name), "{broken");
		const zadd = harness.kv.zadd.bind(harness.kv);
		let bumped = false;
		harness.kv.zadd = async (key, score, member) => {
			if (key === SBX_INDEX && !bumped) {
				bumped = true;
				await harness.kv.set(lockKey(name), "other-sweep", 120);
				await harness.kv.eval(
					DEL_RECORD_IF_HELD,
					[
						lockKey(name),
						sbxKey(name),
						sweepFailKey(name),
						SBX_INDEX,
						sweepGenKey(name),
					],
					["other-sweep", name],
				);
			}
			return zadd(key, score, member);
		};

		await sweep(deps(harness));

		expect(await harness.kv.get(sweepGenKey(name))).toBe("1");
		expect(await harness.kv.get(sweepFailKey(name, "1"))).toBeNull();
		expect(await harness.kv.get(sweepFailKey(name))).toBe("1");
	});
});
