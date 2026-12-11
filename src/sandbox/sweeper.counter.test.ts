import { afterEach, describe, expect, it, vi } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import { SandboxBusyError } from "./backend.js";
import { ProcessListTooLargeError } from "./client.js";
import {
	jobsKey,
	lockKey,
	SBX_INDEX,
	sbxKey,
	sweepFailKey,
} from "./sbx-state.js";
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

function firstStopHangs(harness: Harness, hangCalls = 1) {
	let calls = 0;
	const stop = harness.client.stop.bind(harness.client);
	return {
		...harness.client,
		stop: async (ref: { sandbox: string; sessionId: string }) => {
			calls += 1;
			if (calls <= hangCalls) await new Promise(() => {});
			return stop(ref);
		},
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe("the failure counter lives outside the sandbox record and lock", () => {
	it("counts past a hung call that holds the lock, and stops the sandbox once the lock expires", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		const client = firstStopHangs(harness);
		harness.time.now += 20 * MIN;
		const run = () => sweep(deps(harness, { client, perSandboxTimeoutMs: 20 }));

		const first = await run();
		expect(first.failed[0]?.message).toContain("timed out");
		expect(await counter(harness, name)).toBe(1);

		harness.time.now += 6 * MIN;
		expect((await run()).stopped).toEqual([]);
		expect(await counter(harness, name)).toBe(2);

		harness.time.now += 6 * MIN;
		const third = await run();
		expect(third.stopped).toEqual([]);
		expect(await counter(harness, name)).toBe(3);
		expect(await harness.kv.get(sbxKey(name))).not.toBeNull();

		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 3 * MIN);
		const fourth = await run();
		expect(fourth.stopped).toEqual([name]);
		expect(await harness.kv.get(sweepFailKey(name))).toBeNull();
		expect(JSON.parse((await harness.kv.get(sbxKey(name))) ?? "{}").state).toBe(
			"stopped",
		);
	});

	it("fails again on every sweep that hits a hung stop, then stops once the call is allowed", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		const client = firstStopHangs(harness, 2);
		harness.time.now += 20 * MIN;
		const run = () => sweep(deps(harness, { client, perSandboxTimeoutMs: 20 }));

		const first = await run();
		expect(first.failed.map((f) => f.sandbox)).toEqual([name]);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(Date.now() + 3 * MIN);
		harness.time.now += 6 * MIN;

		const second = await run();
		expect(second.failed.map((f) => f.sandbox)).toEqual([name]);
		expect(await counter(harness, name)).toBe(2);
		vi.setSystemTime(Date.now() + 3 * MIN);
		harness.time.now += 6 * MIN;

		const third = await run();
		expect(third.stopped).toEqual([name]);
	});

	it("never force-stops a sandbox with a fresh heartbeat", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		await harness.kv.set(sbxKey(slot.sandbox), "{broken");

		for (let pass = 0; pass < 5; pass++) await sweep(deps(harness));

		expect(harness.client.stopCalls()).toEqual([]);
		expect(await harness.kv.get(sbxKey(slot.sandbox))).toBe("{broken");
		expect(await counter(harness, slot.sandbox)).toBeGreaterThanOrEqual(3);
	});

	it("stops the current session by name and deletes a corrupt record at the limit", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		await harness.kv.set(sbxKey(name), "{broken");

		const results = [];
		for (let pass = 0; pass < 3; pass++)
			results.push(await sweep(deps(harness)));

		expect(results[0]?.failed[0]).toMatchObject({
			errorName: "CorruptSandboxRecordError",
		});
		expect(results[2]?.stopped).toEqual([name]);
		expect(harness.client.stopCalls()).toEqual([name]);
		expect(await harness.kv.get(sbxKey(name))).toBeNull();
	});

	it("does not count an oversized process listing against the sandbox", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 20 * MIN;
		harness.client.failListCommands(new ProcessListTooLargeError());

		for (let pass = 0; pass < 5; pass++) {
			const result = await sweep(deps(harness));
			expect(result.failed).toHaveLength(1);
		}

		expect(await counter(harness, slot.sandbox)).toBe(0);
		expect(harness.client.stopCalls()).toEqual([]);
	});

	it("resets the counter after a pass that examines the sandbox", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 20 * MIN;
		harness.client.failListCommands(new Error("ps failed"));
		await sweep(deps(harness));
		await sweep(deps(harness));
		expect(await counter(harness, slot.sandbox)).toBe(2);

		harness.client.failListCommands(null);
		await sweep(deps(harness));

		expect(await harness.kv.get(sweepFailKey(slot.sandbox))).toBeNull();
	});

	it("a lock held by a legitimate short call does not count while the sandbox is not eligible", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.kv.setNx(lockKey(slot.sandbox), "admission", 120);

		await sweep(deps(harness));

		expect(await counter(harness, slot.sandbox)).toBe(0);
	});
});

describe("force-stop holds the sandbox lock", () => {
	async function corruptAtLimit(harness: Harness, repoId = 1) {
		const name = await idleSandbox(harness, repoId);
		await harness.kv.set(sbxKey(name), "{broken");
		await harness.kv.set(sweepFailKey(name), "2");
		return name;
	}

	it("does not force-stop while another holder has the lock", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sweepFailKey(name), "5");
		await harness.kv.setNx(lockKey(name), "someone-else", 120);

		const result = await sweep(deps(harness));

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
		expect(await harness.kv.get(sbxKey(name))).not.toBeNull();
	});

	async function forceRace(
		harness: Harness,
		hook: (name: string, slotSessionId: string) => Promise<void>,
	) {
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		const name = slot.sandbox;
		harness.time.now += 20 * MIN;
		harness.client.failListCommands(new Error("ps failed"));
		await harness.kv.set(sweepFailKey(name), "2");
		let hooked = false;
		let locks = 0;
		const original = harness.kv.setNx.bind(harness.kv);
		harness.kv.setNx = async (key, value, ttl) => {
			if (key === lockKey(name) && ++locks === 2) {
				hooked = true;
				await hook(name, slot.sessionId);
			}
			return original(key, value, ttl);
		};
		const result = await sweep(deps(harness));
		expect(hooked).toBe(true);
		return { result, name };
	}

	it("does not kill a run admitted just before the force-stop takes the lock", async () => {
		const harness = createHarness();

		const { result, name } = await forceRace(harness, async () => {
			await harness.backend.acquireSlot(runInput("r2", 1));
		});

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
		expect(await harness.kv.get(sbxKey(name))).not.toBeNull();
	});

	it("treats a fresh last_job_end as live even with no heartbeat", async () => {
		const harness = createHarness();

		const { result, name } = await forceRace(harness, async (sandbox) => {
			const record = JSON.parse(
				(await harness.kv.get(sbxKey(sandbox))) ?? "{}",
			);
			await harness.kv.set(
				sbxKey(sandbox),
				JSON.stringify({ ...record, lastJobEnd: harness.time.now }),
			);
			await harness.kv.zrem(jobsKey(sandbox), "r1");
		});

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
		expect(await harness.kv.get(sbxKey(name))).not.toBeNull();
	});

	it("keeps a run admitted during the stop out until the stop is done", async () => {
		const harness = createHarness();
		const name = await corruptAtLimit(harness);
		let pending: Promise<unknown> = Promise.resolve();
		const stop = harness.client.stop.bind(harness.client);
		const client = {
			...harness.client,
			stop: async (ref: { sandbox: string; sessionId: string }) => {
				pending = harness.backend
					.acquireSlot(runInput("r9", 1))
					.catch((error) => error);
				return stop(ref);
			},
		};

		const result = await sweep(deps(harness, { client }));

		expect(result.stopped).toEqual([name]);
		expect(await pending).toBeInstanceOf(SandboxBusyError);
	});
});

describe("the counter reset after a stop", () => {
	it("leaves the sandbox stopped, not failed, when the reset throws", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		const del = harness.kv.del.bind(harness.kv);
		harness.kv.del = async (...keys: string[]) => {
			if (keys.length === 1 && keys[0] === sweepFailKey(name))
				throw new Error("redis hiccup");
			return del(...keys);
		};

		const result = await sweep(deps(harness));

		expect(result).toEqual({ stopped: [name], failed: [] });
		expect(JSON.parse((await harness.kv.get(sbxKey(name))) ?? "{}").state).toBe(
			"stopped",
		);
		expect(harness.events).toContainEqual({
			type: "sandbox_counter_reset_failed",
			sandbox: name,
			errorName: "Error",
		});
		expect(await counter(harness, name)).toBe(0);
	});
});

describe("the pass and the lock", () => {
	it("stops starting sandboxes once the pass budget is spent", async () => {
		const harness = createHarness();
		await idleSandbox(harness, 1);
		await idleSandbox(harness, 2);
		await idleSandbox(harness, 3);
		let now = harness.time.now + 60 * MIN;
		const clock = () => {
			now += 700;
			return now;
		};

		const result = await sweep(deps(harness, { clock, passBudgetMs: 1000 }));

		expect(result.stopped).toHaveLength(1);
		expect(
			await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf"),
		).toHaveLength(2);
	});

	it("a sweep that timed out cannot write once its lock was taken over", async () => {
		const harness = createHarness();
		const name = await idleSandbox(harness, 1);
		harness.time.now += 20 * MIN;
		let release: () => void = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const stop = harness.client.stop.bind(harness.client);
		const client = {
			...harness.client,
			stop: async (ref: { sandbox: string; sessionId: string }) => {
				await gate;
				return stop(ref);
			},
		};

		await sweep(deps(harness, { client, perSandboxTimeoutMs: 20 }));
		await harness.kv.set(lockKey(name), "someone-else");
		const marker = JSON.stringify({
			state: "running",
			sessionId: "s",
			updatedAt: 1,
		});
		await harness.kv.set(sbxKey(name), marker);
		release();
		await new Promise((resolve) => setTimeout(resolve, 20));

		expect(await harness.kv.get(sbxKey(name))).toBe(marker);
		expect(await harness.kv.get(lockKey(name))).toBe("someone-else");
		expect(
			await harness.kv.zrangebyscore(jobsKey(name), "-inf", "+inf"),
		).toEqual([]);
	});
});
