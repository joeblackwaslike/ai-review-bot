import { describe, expect, it } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import { SandboxBusyError } from "./backend.js";
import { lockKey, SBX_INDEX, sbxKey, sweepFailKey } from "./sbx-state.js";
import { type SweepDeps, sweep } from "./sweeper.js";

const MIN = 60_000;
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
	emit: harness.deps.emit,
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
		await harness.kv.set(sbxKey(name), "{broken");
		await harness.kv.set(sweepFailKey(name), "2");
		const client = {
			...harness.client,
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
