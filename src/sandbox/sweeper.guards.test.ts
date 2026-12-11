import { describe, expect, it, vi } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import type { SandboxEvent } from "./backend.js";
import { lockKey, SBX_INDEX, sbxKey, sweepFailKey } from "./sbx-state.js";
import { type SweepDeps, sweep, sweepRequest } from "./sweeper.js";

const MIN = 60_000;
const IDLE_MS = 10 * MIN;

type Harness = ReturnType<typeof createHarness>;

const sweepDeps = (
	harness: Harness,
	overrides: Partial<SweepDeps> = {},
): SweepDeps => ({
	kv: harness.kv,
	client: harness.client,
	clock: harness.deps.clock,
	root: harness.deps.root,
	idleMs: IDLE_MS,
	maxSessionAgeMs: 24 * 60 * MIN,
	...(harness.deps.emit === undefined ? {} : { emit: harness.deps.emit }),
	...overrides,
});

async function admitted(harness: Harness, repoId: number) {
	const slot = await harness.backend.acquireSlot(
		runInput(`r${repoId}`, repoId),
	);
	await harness.backend.releaseSlot(slot);
	return slot.sandbox;
}

const record = async (harness: Harness, sandbox: string) =>
	JSON.parse((await harness.kv.get(sbxKey(sandbox))) ?? "null");

const rewrite = async (
	harness: Harness,
	sandbox: string,
	change: Record<string, unknown>,
) =>
	harness.kv.set(
		sbxKey(sandbox),
		JSON.stringify({ ...(await record(harness, sandbox)), ...change }),
	);

describe("sweep state handling", () => {
	it("stops a stopping record even when its last_job_end is fresh", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		await rewrite(harness, name, {
			state: "stopping",
			updatedAt: harness.time.now - 6 * MIN,
			lastJobEnd: harness.time.now,
		});

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([name]);
		expect((await record(harness, name)).state).toBe("stopped");
	});

	it("leaves a fresh stopping record to the sweep that owns it", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		await rewrite(harness, name, {
			state: "stopping",
			updatedAt: harness.time.now,
			lastJobEnd: harness.time.now - 20 * MIN,
		});

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([]);
	});

	it("stops a starting record whose owner crashed and leaves a fresh one", async () => {
		const harness = createHarness();
		const stale = await admitted(harness, 1);
		const fresh = await admitted(harness, 2);
		await rewrite(harness, stale, {
			state: "starting",
			updatedAt: harness.time.now - 6 * MIN,
			lastJobEnd: harness.time.now - 30 * MIN,
		});
		await rewrite(harness, fresh, {
			state: "starting",
			updatedAt: harness.time.now,
			lastJobEnd: harness.time.now - 30 * MIN,
		});

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([stale]);
	});

	it("orders idle time by last_job_end, then session start, then updatedAt", async () => {
		const harness = createHarness();
		const a = await admitted(harness, 1);
		const b = await admitted(harness, 2);
		const c = await admitted(harness, 3);
		const now = harness.time.now;
		await rewrite(harness, a, {
			lastJobEnd: now,
			sessionStartedAt: now - 60 * MIN,
			updatedAt: now - 60 * MIN,
		});
		await rewrite(harness, b, {
			lastJobEnd: undefined,
			sessionStartedAt: now - 60 * MIN,
			updatedAt: now,
		});
		await rewrite(harness, c, {
			lastJobEnd: undefined,
			sessionStartedAt: undefined,
			updatedAt: now,
		});

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([b]);
	});

	it("stops the sandbox's current session even when the record names a stale one", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		await rewrite(harness, name, {
			sessionId: "stale-session",
			lastJobEnd: harness.time.now - 20 * MIN,
		});

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([name]);
		expect(harness.client.stopCalls()).toEqual([name]);
		expect((await harness.client.currentSession(name))?.status).toBe("ended");
	});

	it("never records stopped while the session is still running", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		harness.time.now += 20 * MIN;
		const client = { ...harness.client, stop: async () => {} };

		const result = await sweep(sweepDeps(harness, { client }));

		expect(result.stopped).toEqual([]);
		expect(result.failed.map((f) => f.sandbox)).toEqual([name]);
		expect((await record(harness, name)).state).not.toBe("stopped");
	});

	it("rechecks the record under the lock", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		harness.time.now += 20 * MIN;
		const original = harness.kv.setNx.bind(harness.kv);
		harness.kv.setNx = async (key, value, ttl) => {
			const got = await original(key, value, ttl);
			if (got && key === lockKey(name))
				await rewrite(harness, name, { lastJobEnd: harness.time.now });
			return got;
		};

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
	});
});

describe("sweep index and locking", () => {
	it("drops a stopped sandbox from the index only under the lock", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		await rewrite(harness, name, { state: "stopped" });
		await harness.kv.setNx(lockKey(name), "someone-else", 120);

		await sweep(sweepDeps(harness));
		expect(await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual([
			name,
		]);

		await harness.kv.del(lockKey(name));
		await sweep(sweepDeps(harness));
		expect(await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual(
			[],
		);
	});

	it("removes a reaped sandbox from the index", async () => {
		const harness = createHarness();
		await admitted(harness, 1);
		harness.time.now += 20 * MIN;

		await sweep(sweepDeps(harness));

		expect(await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual(
			[],
		);
	});

	it("a held lock stops nothing and raises no failure", async () => {
		const harness = createHarness();
		const name = await admitted(harness, 1);
		harness.time.now += 20 * MIN;
		await harness.kv.setNx(lockKey(name), "someone-else", 120);

		const result = await sweep(sweepDeps(harness));

		expect(result).toEqual({ stopped: [], failed: [] });
		expect(harness.client.stopCalls()).toEqual([]);
		expect(
			harness.events.filter((e) => e.type === "sandbox_sweep_failed"),
		).toEqual([]);
	});
});

describe("sweep failures", () => {
	it("a corrupt record does not abort the other sandboxes and is reported", async () => {
		const harness = createHarness();
		const bad = await admitted(harness, 1);
		const good = await admitted(harness, 2);
		harness.time.now += 20 * MIN;
		await harness.kv.set(sbxKey(bad), "{broken");

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([good]);
		expect(result.failed).toEqual([
			expect.objectContaining({
				sandbox: bad,
				errorName: "CorruptSandboxRecordError",
			}),
		]);
	});

	it("gives up on a sandbox that exceeds the per-sandbox timeout and goes on", async () => {
		const harness = createHarness();
		const slow = await admitted(harness, 1);
		const quick = await admitted(harness, 2);
		harness.time.now += 20 * MIN;
		const stop = harness.client.stop.bind(harness.client);
		const client = {
			...harness.client,
			stop: async (ref: { sandbox: string; sessionId: string }) => {
				if (ref.sandbox === slow) await new Promise(() => {});
				return stop(ref);
			},
		};

		const result = await sweep(
			sweepDeps(harness, { client, perSandboxTimeoutMs: 20 }),
		);

		expect(result.stopped).toEqual([quick]);
		expect(result.failed[0]).toMatchObject({ sandbox: slow });
		expect(result.failed[0]?.message).toContain("timed out");
	});

	it("looks at no more than the cap per pass, least recently examined first", async () => {
		const harness = createHarness();
		const first = await admitted(harness, 1);
		harness.time.now += 1000;
		const second = await admitted(harness, 2);
		await rewrite(harness, second, {
			lastJobEnd: harness.time.now - 30 * MIN,
		});
		await rewrite(harness, first, { lastJobEnd: harness.time.now });
		harness.time.now += 5000;
		const deps = sweepDeps(harness, { maxSandboxesPerPass: 1 });

		expect((await sweep(deps)).stopped).toEqual([]);
		expect((await sweep(deps)).stopped).toEqual([second]);
	});

	it("counts consecutive failures, resets on success, and force-stops after the limit", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		const name = slot.sandbox;
		harness.time.now += 20 * MIN;
		harness.client.failListCommands(new Error("ps failed"));

		await sweep(sweepDeps(harness));
		await sweep(sweepDeps(harness));
		expect(Number(await harness.kv.get(sweepFailKey(name)))).toBe(2);

		harness.client.failListCommands(null);
		await sweep(sweepDeps(harness));
		expect(await harness.kv.get(sweepFailKey(name))).toBeNull();

		harness.client.failListCommands(new Error("ps failed"));
		await sweep(sweepDeps(harness));
		await sweep(sweepDeps(harness));
		const forced = await sweep(sweepDeps(harness));

		expect(forced.stopped).toEqual([name]);
		expect(await harness.kv.get(sbxKey(name))).toBeNull();
		expect(await harness.kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual(
			[],
		);
		expect(harness.events).toContainEqual({
			type: "sandbox_force_stopped",
			sandbox: name,
			failures: 3,
		});
	});

	it("counts a fresh heartbeat as live even when the process list shows no job process", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		const job = await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 20 * MIN;
		await harness.backend.pollJob(job);
		harness.client.killProcessesMatching(
			slot.sandbox,
			`${harness.deps.root}/jobs/r1`,
		);

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
	});

	it("logs a throwing event sink instead of dropping it", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		const harness = createHarness();
		await admitted(harness, 1);
		harness.time.now += 20 * MIN;

		await sweep(
			sweepDeps(harness, {
				emit: (_event: SandboxEvent) => {
					throw new Error("sink down");
				},
			}),
		);

		expect(spy).toHaveBeenCalled();
		spy.mockRestore();
	});

	it("answers 500 when any sandbox failed", async () => {
		const harness = createHarness();
		const bad = await admitted(harness, 1);
		await harness.kv.set(sbxKey(bad), "{broken");

		const result = await sweepRequest({
			authorization: "Bearer cron",
			secret: "cron",
			buildDeps: () => sweepDeps(harness),
		});

		expect(result.status).toBe(500);
		expect(result.body).toMatchObject({ failed: [{ sandbox: bad }] });
	});
});
