import { describe, expect, it } from "vitest";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import { SlotReleasedError, sandboxNameOf } from "./backend.js";
import { createFakeSandboxClient } from "./fake-client.js";
import { jobDirOf, jobsKey, lockKey, readSbx } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const DIR = jobDirOf(ROOT, "r1");
const WRAPPER_ARGS = `timeout --kill-after=30s 420s node ${ROOT}/bin/job-test.mjs ${DIR}`;
const DONE = JSON.stringify({
	state: "done",
	startedAt: "2026-12-05T12:00:00.000Z",
	updatedAt: "2026-12-05T12:00:01.000Z",
});

async function started() {
	const harness = createHarness();
	const slot = await harness.backend.acquireSlot(runInput("r1"));
	const job = await harness.backend.startJob(slot, jobInput("r1"));
	return { ...harness, slot, job };
}

const launches = (client: { commandLog(): { detached?: boolean }[] }) =>
	client.commandLog().filter((command) => command.detached).length;

const killTargets = (client: {
	commandLog(): { cmd: string; args?: string[] }[];
}) =>
	client
		.commandLog()
		.filter((command) => command.cmd === "kill")
		.map((command) => command.args?.at(-1));

describe("a forged pid file", () => {
	it("does not stop startJob from launching", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${DIR}/pid`, "999999\n");

		const job = await backend.startJob(slot, jobInput("r1"));

		expect(launches(client)).toBe(1);
		expect(job.pid).toBe(client.liveProcesses(NAME)[0]?.pid);
	});

	it("is not adopted next to a status that is not terminal", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${DIR}/pid`, "999999\n");
		client.putFile(
			NAME,
			`${DIR}/status.json`,
			JSON.stringify({
				state: "running",
				startedAt: "2026-12-05T12:00:00.000Z",
				updatedAt: "2026-12-05T12:00:01.000Z",
			}),
		);

		await backend.startJob(slot, jobInput("r1"));

		expect(launches(client)).toBe(1);
	});

	it("is adopted when a terminal status exists, without a launch", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${DIR}/pid`, "999999\n");
		client.putFile(NAME, `${DIR}/status.json`, DONE);

		await backend.startJob(slot, jobInput("r1"));

		expect(launches(client)).toBe(0);
	});
});

describe("process identity before a signal", () => {
	it("never signals a pid number a different process has reused", async () => {
		const { backend, client, job } = await started();
		const leader = job.pid ?? 0;
		client.killProcessesMatching(NAME, DIR);
		client.reusePid(NAME, leader);

		await backend.cancelJob(job);

		expect(client.liveProcesses(NAME).map((p) => p.pid)).toEqual([leader]);
		expect(killTargets(client)).toEqual([]);
	});

	it("never signals a group number a different process has reused", async () => {
		const { backend, client, job } = await started();
		const leader = job.pid ?? 0;
		client.addProcess(NAME, { pid: 900, pgid: leader, args: "sleep 999" });
		await backend.pollJob(job);
		client.killProcessesMatching(NAME, DIR);
		client.reusePid(NAME, 900, { pgid: 900 });
		client.reusePid(NAME, leader, { pgid: leader });

		await backend.cancelJob(job);

		expect(killTargets(client)).toEqual([]);
		expect(client.liveProcesses(NAME)).toHaveLength(2);
	});

	it("signals a recorded child that survives its leader, by its recorded start time", async () => {
		const { backend, client, job } = await started();
		client.addProcess(NAME, {
			pid: 900,
			pgid: job.pid ?? 0,
			args: "sleep 999",
		});
		await backend.pollJob(job);
		client.killProcessesMatching(NAME, DIR);

		await backend.cancelJob(job);

		expect(client.liveProcesses(NAME)).toEqual([]);
	});

	it("carries the recorded groups across a permitted relaunch", async () => {
		const { backend, client, slot, job } = await started();
		client.addProcess(NAME, {
			pid: 900,
			pgid: job.pid ?? 0,
			args: "sleep 999",
		});
		await backend.pollJob(job);
		client.killProcessesMatching(NAME, DIR);

		const relaunched = await backend.startJob(slot, jobInput("r1"));

		expect(relaunched.seen?.map((entry) => entry.pid)).toEqual(
			expect.arrayContaining([job.pid, 900, relaunched.pid]),
		);
		await backend.cancelJob(relaunched);
		expect(client.liveProcesses(NAME)).toEqual([]);
	});
});

describe("admission against a release", () => {
	it("rolls back and throws when the run is released while it is admitted", async () => {
		const { backend, kv, client } = createHarness();
		const zadd = kv.zadd.bind(kv);
		kv.zadd = async (key, score, member) => {
			const result = await zadd(key, score, member);
			if (key.startsWith("jobs:")) await kv.set("run-released:r1", "1");
			return result;
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			SlotReleasedError,
		);

		expect(client.stopCalls()).toEqual([NAME]);
		expect((await readSbx(kv, NAME))?.state).toBe("stopped");
		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([]);
		expect(await kv.get("run-slot:r1")).toBeNull();
	});

	it("catches a release recorded after the slot was saved", async () => {
		const { backend, kv, client } = createHarness();
		const set = kv.set.bind(kv);
		kv.set = async (key, ...rest) => {
			const result = await set(key, ...rest);
			if (key === "run-slot:r1") await set("run-released:r1", "1");
			return result;
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			SlotReleasedError,
		);

		expect(client.stopCalls()).toEqual([NAME]);
		expect(await kv.get("run-slot:r1")).toBeNull();
	});

	it("leaves a session it did not create running", async () => {
		const { backend, kv, client } = createHarness();
		await backend.acquireSlot(runInput("r0"));
		const zadd = kv.zadd.bind(kv);
		kv.zadd = async (key, score, member) => {
			const result = await zadd(key, score, member);
			if (key.startsWith("jobs:") && member === "r1")
				await kv.set("run-released:r1", "1");
			return result;
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			SlotReleasedError,
		);

		expect(client.stopCalls()).toEqual([]);
		expect((await readSbx(kv, NAME))?.state).toBe("running");
		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([
			"r0",
		]);
	});
});

describe("a failed admission after the lock was lost", () => {
	it("leaves the session and the record alone and surfaces the error", async () => {
		const { backend, kv, client } = createHarness();
		client.listCommands = async () => {
			await kv.del(lockKey(NAME));
			throw new Error("ps down");
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			"ps down",
		);

		expect(client.stopCalls()).toEqual([]);
		expect((await client.currentSession(NAME))?.status).toBe("running");
		expect((await readSbx(kv, NAME))?.state).toBe("starting");
	});
});

describe("a rollback after the lock was lost", () => {
	it("does not stop the session or rewrite the record it no longer owns", async () => {
		const { backend, kv, client } = createHarness();
		const zadd = kv.zadd.bind(kv);
		kv.zadd = async (key, score, member) => {
			if (key.startsWith("jobs:")) {
				await kv.del(lockKey(NAME));
				throw new Error("kv down");
			}
			return zadd(key, score, member);
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			"kv down",
		);

		expect(client.stopCalls()).toEqual([]);
		expect((await readSbx(kv, NAME))?.state).toBe("starting");
	});
});

describe("two launches racing", () => {
	function racing(forgedPid: string | null) {
		const fake = createFakeSandboxClient();
		const client = Object.assign(Object.create(fake), {
			run: async (
				ref: Parameters<typeof fake.run>[0],
				command: Parameters<typeof fake.run>[1],
			) => {
				const result = await fake.run(ref, command);
				if (command.detached) {
					fake.addProcess(NAME, { pid: 3, pgid: 3, args: WRAPPER_ARGS });
					if (forgedPid !== null) fake.putFile(NAME, `${DIR}/pid`, forgedPid);
				}
				return result;
			},
		});
		return { fake, harness: createHarness({ client }) };
	}

	it("records the process the pid file names when it is listed with the token", async () => {
		const { fake, harness } = racing(null);
		const slot = await harness.backend.acquireSlot(runInput("r1"));

		const job = await harness.backend.startJob(slot, jobInput("r1"));

		const real = fake.liveProcesses(NAME).find((p) => p.pid !== 3);
		expect(real).toBeDefined();
		expect(job.pid).toBe(real?.pid);
	});

	it("records no pid when the file names a process that is not listed", async () => {
		const { harness } = racing("424242\n");
		const slot = await harness.backend.acquireSlot(runInput("r1"));

		const job = await harness.backend.startJob(slot, jobInput("r1"));

		expect(job.pid).toBeNull();
	});
});

describe("descendants that cannot be found", () => {
	it("marks the sandbox draining after a cancel that had processes, and the next admission rotates it", async () => {
		const { backend, kv, client, slot, job } = await started();

		await backend.cancelJob(job);

		expect((await readSbx(kv, NAME))?.state).toBe("draining");
		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([]);
		const next = await backend.acquireSlot(runInput("r2"));
		expect(next.sessionId).not.toBe(slot.sessionId);
		expect(client.sessionsCreated(NAME)).toBe(2);
	});

	it("keeps other runs' jobs alive: a draining sandbox is not rotated while another run is live", async () => {
		const { backend, kv } = await started();
		const other = await backend.acquireSlot(runInput("r2"));
		await backend.startJob(other, jobInput("r2"));
		const slot = JSON.parse((await kv.get("run-slot:r1")) ?? "{}");

		await backend.cancelJob(slot.job);

		await expect(backend.acquireSlot(runInput("r3"))).rejects.toThrow("busy");
	});

	it("does not mark a sandbox draining when the cancelled job had no processes", async () => {
		const { backend, kv, client, slot, job } = await started();
		client.killProcessesMatching(NAME, DIR);

		await backend.cancelJob(job);

		expect((await readSbx(kv, NAME))?.state).toBe("running");
		await backend.releaseSlot(slot);
	});

	it("marks the sandbox draining when a process survives SIGKILL", async () => {
		const { backend, kv, client, job } = await started();
		client.setKillBehavior("immortal");

		await expect(backend.cancelJob(job)).rejects.toThrow("did not exit");

		expect((await readSbx(kv, NAME))?.state).toBe("draining");
	});
});
