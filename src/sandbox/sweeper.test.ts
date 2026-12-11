import { describe, expect, it } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import { sandboxNameOf } from "./backend.js";
import { jobDirOf, lockKey, sbxKey } from "./sbx-state.js";
import { sweep } from "./sweeper.js";

const MIN = 60_000;
const IDLE_MS = 10 * MIN;

type Harness = ReturnType<typeof createHarness>;

const sweepDeps = (harness: Harness) => ({
	kv: harness.kv,
	client: harness.client,
	clock: harness.deps.clock,
	root: harness.deps.root,
	idleMs: IDLE_MS,
	maxSessionAgeMs: 24 * 60 * MIN,
	...(harness.deps.emit === undefined ? {} : { emit: harness.deps.emit }),
});

async function finishedRun(harness: Harness, runId: string, repoId: number) {
	const slot = await harness.backend.acquireSlot(runInput(runId, repoId));
	await harness.backend.startJob(slot, jobInput(runId, repoId));
	harness.client.killProcessesMatching(
		slot.sandbox,
		jobDirOf(harness.deps.root, runId),
	);
	await harness.backend.releaseSlot(slot);
	return slot.sandbox;
}

describe("sweep", () => {
	it("stops only idle sandboxes with no live job", async () => {
		const harness = createHarness();
		const idle = await finishedRun(harness, "r1", 1);
		harness.time.now += 6 * MIN;
		const recent = await finishedRun(harness, "r2", 2);
		const busySlot = await harness.backend.acquireSlot(runInput("r3", 3));
		await harness.backend.startJob(busySlot, jobInput("r3", 3));
		harness.time.now += 5 * MIN;

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([idle]);
		expect(harness.client.stopCalls()).toEqual([idle]);
		expect(recent).not.toBe(idle);
		const record = JSON.parse((await harness.kv.get(sbxKey(idle))) ?? "{}");
		expect(record.state).toBe("stopped");
	});

	it("a live command with stale heartbeats is never stopped", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 60 * MIN;

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
		expect(harness.client.liveProcesses(slot.sandbox)).toHaveLength(1);
		const jobs = await harness.kv.zrangebyscore(
			`jobs:${slot.sandbox}`,
			"-inf",
			"+inf",
		);
		expect(jobs).toEqual(["r1"]);
	});

	it("drops a stale entry with no process and then stops the idle sandbox", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		harness.time.now += 60 * MIN;

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([slot.sandbox]);
		expect(
			await harness.kv.zrangebyscore(`jobs:${slot.sandbox}`, "-inf", "+inf"),
		).toEqual([]);
	});

	it("reaps a sandbox past the maximum session age whose only live job is a stale heartbeat", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 25 * 60 * MIN;

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([slot.sandbox]);
	});

	it("keeps a sandbox past the maximum session age while a heartbeat is fresh", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		const job = await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 25 * 60 * MIN;
		await harness.backend.pollJob(job);

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([]);
	});

	it("never stops a sandbox whose command listing fails", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.startJob(slot, jobInput("r1", 1));
		harness.time.now += 60 * MIN;
		harness.client.failListCommands(new Error("listing unavailable"));

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([]);
		expect(harness.client.stopCalls()).toEqual([]);
		expect(harness.events.at(-1)).toMatchObject({
			type: "sandbox_sweep_failed",
		});
	});

	it("skips a sandbox whose lock is held by an admission", async () => {
		const harness = createHarness();
		const name = await finishedRun(harness, "r1", 1);
		harness.time.now += 20 * MIN;
		await harness.kv.setNx(lockKey(name), "someone-else", 120);

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([]);
	});

	it("repairs a missed earlier sweep that died after marking the sandbox stopping", async () => {
		const harness = createHarness();
		const name = await finishedRun(harness, "r1", 1);
		harness.time.now += 20 * MIN;
		const record = JSON.parse((await harness.kv.get(sbxKey(name))) ?? "{}");
		await harness.kv.set(
			sbxKey(name),
			JSON.stringify({
				...record,
				state: "stopping",
				updatedAt: harness.time.now,
			}),
		);
		harness.time.now += 6 * MIN;

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([name]);
		const after = JSON.parse((await harness.kv.get(sbxKey(name))) ?? "{}");
		expect(after.state).toBe("stopped");
	});

	it("catches an idle sandbox on the next sweep after an earlier one found it too young", async () => {
		const harness = createHarness();
		const name = await finishedRun(harness, "r1", 1);
		harness.time.now += 9 * MIN;
		expect((await sweep(sweepDeps(harness))).stopped).toEqual([]);

		harness.time.now += 2 * MIN;

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([name]);
		expect((await sweep(sweepDeps(harness))).stopped).toEqual([]);
	});

	it("marks a sandbox stopped when the platform already ended its session", async () => {
		const harness = createHarness();
		const name = await finishedRun(harness, "r1", 1);
		harness.client.endSession(name);
		harness.time.now += 20 * MIN;

		const result = await sweep(sweepDeps(harness));

		expect(result.stopped).toEqual([name]);
		expect(harness.client.sessionsCreated(name)).toBe(1);
	});

	it("uses the session start when a sandbox never ran a job", async () => {
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.releaseSlot(slot);
		const record = JSON.parse(
			(await harness.kv.get(sbxKey(slot.sandbox))) ?? "{}",
		);
		delete record.lastJobEnd;
		await harness.kv.set(sbxKey(slot.sandbox), JSON.stringify(record));
		harness.time.now += 20 * MIN;

		expect((await sweep(sweepDeps(harness))).stopped).toEqual([slot.sandbox]);
		expect(sandboxNameOf(1)).toBe(slot.sandbox);
	});
});
