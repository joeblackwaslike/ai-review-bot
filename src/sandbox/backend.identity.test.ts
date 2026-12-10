import { describe, expect, it } from "vitest";
import { SET_IF_HELD } from "../feedback/kv-scripts.js";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import {
	SandboxBusyError,
	SlotReleasedError,
	sandboxNameOf,
} from "./backend.js";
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

	it("marks the sandbox draining before the first kill signal is sent", async () => {
		const { backend, kv, client, job } = await started();
		const states: (string | undefined)[] = [];
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			if (command.cmd === "kill") states.push((await readSbx(kv, NAME))?.state);
			return run(ref, command);
		};

		await backend.cancelJob(job);

		expect(states.length).toBeGreaterThan(0);
		expect(new Set(states)).toEqual(new Set(["draining"]));
	});

	it("still sends the kill signals when marking the sandbox draining fails", async () => {
		const { backend, kv, client, job } = await started();
		const writes = kv.eval.bind(kv);
		kv.eval = async (...args: Parameters<typeof kv.eval>) => {
			if (args[0] === SET_IF_HELD) throw new Error("kv down");
			return writes(...args);
		};

		await expect(backend.cancelJob(job)).rejects.toThrow("kv down");

		expect(client.liveProcesses(NAME).some((p) => p.args.includes(DIR))).toBe(
			false,
		);
	});

	it("marks the sandbox draining when a process survives SIGKILL", async () => {
		const { backend, kv, client, job } = await started();
		client.setKillBehavior("immortal");

		await expect(backend.cancelJob(job)).rejects.toThrow("did not exit");

		expect((await readSbx(kv, NAME))?.state).toBe("draining");
	});
});

describe("review round four", () => {
	it("does not relaunch when reading the status fails and a terminal status is present", async () => {
		const { backend, client, slot } = await started();
		client.killProcessesMatching(NAME, DIR);
		client.putFile(NAME, `${DIR}/status.json`, DONE);
		const read = client.readFile.bind(client);
		client.readFile = async (ref, path, max) => {
			if (path.endsWith("/status.json")) throw new Error("transport down");
			return read(ref, path, max);
		};
		const before = launches(client);

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			"transport down",
		);

		expect(launches(client)).toBe(before);
		expect(client.hasFile(NAME, `${DIR}/status.json`)).toBe(true);
	});

	it("reads a schema-invalid status as no terminal status and relaunches", async () => {
		const { backend, client, slot } = await started();
		client.killProcessesMatching(NAME, DIR);
		client.putFile(NAME, `${DIR}/status.json`, '{"state":"nonsense"}');
		const before = launches(client);

		await backend.startJob(slot, jobInput("r1"));

		expect(launches(client)).toBe(before + 1);
	});

	it("adopts a live replacement wrapper when the recorded pid is dead", async () => {
		const { backend, client, slot, job } = await started();
		client.killProcessesMatching(NAME, DIR);
		client.addProcess(NAME, { pid: 777, pgid: 777, args: WRAPPER_ARGS });
		client.putFile(NAME, `${DIR}/pid`, "777\n");
		const before = launches(client);

		const retry = await backend.startJob(slot, jobInput("r1"));

		expect(retry.pid).toBe(777);
		expect(retry.pid).not.toBe(job.pid);
		expect(retry.seen?.map((entry) => entry.pid)).toContain(777);
		expect(launches(client)).toBe(before);
	});

	it("does not let a second same-run acquire overwrite the first one's job record", async () => {
		const { backend, kv, slot } = await started();
		let first = true;
		const get = kv.get.bind(kv);
		kv.get = async (key) => {
			if (key === "run-slot:r1" && first) {
				first = false;
				return null;
			}
			return get(key);
		};

		const again = await backend.acquireSlot(runInput("r1"));

		expect(again).toEqual(slot);
		expect(JSON.parse((await get("run-slot:r1")) ?? "{}").job).toBeDefined();
	});

	it("persists a full seen history that changed and keeps the newest 64", async () => {
		const { backend, kv, client, job } = await started();
		const stored = JSON.parse((await kv.get("run-slot:r1")) ?? "{}");
		stored.job.seen = Array.from({ length: 64 }, (_, i) => ({
			pid: 2000 + i,
			pgid: 2000 + i,
			startedAt: `old${i}`,
		}));
		await kv.set("run-slot:r1", JSON.stringify(stored));
		client.addProcess(NAME, { pid: 950, pgid: 950, args: `node x ${DIR}` });

		await backend.pollJob(job);

		const after = JSON.parse((await kv.get("run-slot:r1")) ?? "{}").job.seen;
		expect(after).toHaveLength(64);
		expect(after.map((entry: { pid: number }) => entry.pid)).toContain(950);
		expect(after.map((entry: { pid: number }) => entry.pid)).not.toContain(
			2000,
		);
	});

	it("keeps the kill command's exit code and stderr in the survivor error", async () => {
		const { backend, client, job } = await started();
		client.failCommand("kill", 1, "Operation not permitted");

		await expect(backend.cancelJob(job)).rejects.toThrow(
			/did not exit after SIGKILL; .*exited 1: Operation not permitted/,
		);
	});
});

describe("review round five", () => {
	it("keeps the cancel error and attaches a drain failure as its cause", async () => {
		const { backend, kv, client, job } = await started();
		client.setKillBehavior("immortal");
		const zrem = kv.zrem.bind(kv);
		kv.zrem = async (key, member) => {
			if (key.startsWith("jobs:")) throw new Error("drain kv down");
			return zrem(key, member);
		};

		const error = await backend.cancelJob(job).catch((e) => e);

		expect(error.message).toContain("did not exit");
		expect((error.cause as Error).message).toBe("drain kv down");
	});

	it("writes only the heartbeat fields over a record that changed during the extension", async () => {
		const { backend, kv, client, time, job } = await started();
		time.now += 120_000;
		client.extendTimeout = async () => {
			const stored = JSON.parse((await kv.get("run-slot:r1")) ?? "{}");
			stored.job.pid = 777;
			await kv.set("run-slot:r1", JSON.stringify(stored));
		};

		await backend.pollJob(job);

		const after = JSON.parse((await kv.get("run-slot:r1")) ?? "{}");
		expect(after.job.pid).toBe(777);
		expect(after.lastExtendedAt).toBe(time.now);
	});

	it("does not take a bare bash wrapper in preflight for a launched job", async () => {
		const harness = createHarness({ launchWaitMs: 300 });
		const slot = await harness.backend.acquireSlot(runInput("r1"));
		harness.client.deferLaunches(true);
		harness.client.addProcess(NAME, {
			pid: 50,
			pgid: 50,
			args: `bash -c script -- ${DIR} 420 entry root attempt`,
		});

		await expect(
			harness.backend.startJob(slot, jobInput("r1")),
		).rejects.toThrow("did not start within");
	});

	it("reports the terminal status a job wrote between the status read and the listing", async () => {
		const { backend, client, job } = await started();
		client.killProcessesMatching(NAME, DIR);
		const list = client.listCommands.bind(client);
		client.listCommands = async (ref) => {
			client.putFile(NAME, `${DIR}/status.json`, DONE);
			return list(ref);
		};

		await expect(backend.pollJob(job)).resolves.toMatchObject({
			state: "done",
		});
	});

	it("still reports a job that exited without any final status as failed", async () => {
		const { backend, client, job } = await started();
		client.killProcessesMatching(NAME, DIR);

		await expect(backend.pollJob(job)).resolves.toMatchObject({
			state: "failed",
		});
	});

	it("skips the destructive cleanup and turns the admission away when the lock expired during the resume", async () => {
		const { backend, kv, client } = createHarness();
		const list = client.listCommands.bind(client);
		client.listCommands = async (ref) => {
			await kv.del(lockKey(NAME));
			return list(ref);
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toBeInstanceOf(
			SandboxBusyError,
		);

		expect(client.commandLog().some((c) => c.cmd === "bash")).toBe(false);
		expect(client.stopCalls()).toEqual([]);
	});
});
