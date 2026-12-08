import { describe, expect, it } from "vitest";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import {
	JobCancelledError,
	LaunchError,
	SlotReleasedError,
	sandboxNameOf,
} from "./backend.js";
import { createFakeSandboxClient } from "./fake-client.js";
import { jobDirOf, jobsKey, readSbx } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const DIR = jobDirOf(ROOT, "r1");
const WRAPPER_ARGS = `timeout --kill-after=30s 420s node ${ROOT}/bin/job-test.mjs ${DIR}`;

async function started(overrides = {}) {
	const harness = createHarness(overrides);
	const slot = await harness.backend.acquireSlot(runInput("r1"));
	const job = await harness.backend.startJob(slot, jobInput("r1"));
	return { ...harness, slot, job };
}

const storedJob = async (kv: { get(key: string): Promise<string | null> }) =>
	JSON.parse((await kv.get("run-slot:r1")) ?? "{}").job;

describe("startJob validation", () => {
	it("rejects a repo id that differs from the slot before writing anything", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const input = jobInput("r1");
		const logged = client.commandLog().length;

		await expect(
			backend.startJob(slot, { ...input, repo: { ...input.repo, id: 8 } }),
		).rejects.toThrow("repo id mismatch");

		expect(client.hasFile(NAME, `${DIR}/input.json`)).toBe(false);
		expect(client.commandLog()).toHaveLength(logged);
	});
});

describe("the release tombstone", () => {
	it("refuses to start a job for a released run", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.releaseSlot(slot);

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			SlotReleasedError,
		);

		expect(client.liveProcesses(NAME)).toEqual([]);
		expect(client.hasFile(NAME, `${DIR}/input.json`)).toBe(false);
	});

	it("refuses to admit a released run again", async () => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.releaseSlot(slot);

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			SlotReleasedError,
		);
	});

	it("marks the run released before it cancels anything", async () => {
		const { backend, kv, client } = await started();
		const order: string[] = [];
		const set = kv.set.bind(kv);
		kv.set = async (key, ...rest) => {
			if (key.startsWith("run-released:")) order.push("released");
			return set(key, ...rest);
		};
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			if (command.cmd === "kill") order.push("kill");
			return run(ref, command);
		};
		const { slot } = await storedSlot(kv);

		await backend.releaseSlot(slot);

		expect(order[0]).toBe("released");
		expect(order).toContain("kill");
	});

	it("does not let a poll heartbeat put a released run back in the job set", async () => {
		const { backend, kv, job, slot } = await started();
		await backend.releaseSlot(slot);

		await backend.pollJob(job);

		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([]);
	});

	it("undoes a heartbeat that lands while the release is being recorded", async () => {
		const { backend, kv, client, job } = await started();
		const zadd = kv.zadd.bind(kv);
		kv.zadd = async (key, score, member) => {
			const result = await zadd(key, score, member);
			if (key.startsWith("jobs:")) await kv.set("run-released:r1", "1");
			return result;
		};
		client.addProcess(NAME, { pid: 3, pgid: 3, args: WRAPPER_ARGS });

		await backend.pollJob(job);

		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([]);
	});

	it("kills a launch that finishes after the run was released and does not record it", async () => {
		const { backend, kv, client, events } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			const result = await run(ref, command);
			if (command.detached) await kv.set("run-released:r1", "1");
			return result;
		};

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			SlotReleasedError,
		);

		expect(client.liveProcesses(NAME)).toEqual([]);
		expect(await storedJob(kv)).toBeUndefined();
		expect(events.some((event) => event.type === "job_start")).toBe(false);
	});
});

async function storedSlot(kv: { get(key: string): Promise<string | null> }) {
	return JSON.parse((await kv.get("run-slot:r1")) ?? "{}");
}

describe("a launch that fails at once", () => {
	it("throws with the sanitized stderr without waiting out the launch timeout", async () => {
		const { backend, client, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.failLaunch(127, "setsid: not found\u001b[31m");
		const before = time.now;

		const error = await backend.startJob(slot, jobInput("r1")).catch((e) => e);

		expect(error).toBeInstanceOf(LaunchError);
		expect(error.message).toContain("exited with 127");
		expect(error.message).toContain("setsid: not found");
		expect(error.message).not.toContain("\u001b");
		expect(time.now - before).toBeLessThan(1000);
	});
});

describe("a failed admission", () => {
	it("rolls the sandbox back to stopped and stops the session it created", async () => {
		const { backend, kv, client } = createHarness();
		const zadd = kv.zadd.bind(kv);
		kv.zadd = async (key, score, member) => {
			if (key.startsWith("jobs:")) throw new Error("kv down");
			return zadd(key, score, member);
		};

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			"kv down",
		);

		expect((await readSbx(kv, NAME))?.state).toBe("stopped");
		expect(client.stopCalls()).toEqual([NAME]);
	});
});

describe("the job pid", () => {
	it("is found once the process appears, when the wrapper wrote its pid file first", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.hideProcesses(1);

		const job = await backend.startJob(slot, jobInput("r1"));

		expect(job.pid).toBe(client.liveProcesses(NAME)[0]?.pid);
	});

	it("is the wrapper the pid file names, never a competing duplicate", async () => {
		const fake = createFakeSandboxClient();
		const client = Object.assign(Object.create(fake), {
			run: async (
				ref: Parameters<typeof fake.run>[0],
				command: Parameters<typeof fake.run>[1],
			) => {
				const result = await fake.run(ref, command);
				if (command.detached)
					fake.addProcess(NAME, { pid: 3, pgid: 3, args: WRAPPER_ARGS });
				return result;
			},
		});
		const harness = createHarness({ client });
		const slot = await harness.backend.acquireSlot(runInput("r1"));

		const job = await harness.backend.startJob(slot, jobInput("r1"));

		const real = fake.liveProcesses(NAME).find((process) => process.pid !== 3);
		expect(job.pid).toBe(real?.pid);
	});

	it("records the process groups seen at launch and by later polls", async () => {
		const { backend, client, kv, job } = await started();
		client.addProcess(NAME, { pid: 950, pgid: 950, args: `node x ${DIR}` });

		await backend.pollJob(job);

		const stored = await storedJob(kv);
		expect(stored.pgids).toEqual(
			expect.arrayContaining([job.pid, 950].filter(Boolean)),
		);
	});
});

describe("cancelJob verification", () => {
	it("kills a child with unrelated args that outlives its leader", async () => {
		const { backend, client, job } = await started();
		client.addProcess(NAME, {
			pid: 900,
			pgid: job.pid ?? 0,
			args: "sleep 999",
		});
		client.killProcessesMatching(NAME, DIR);

		await backend.cancelJob(job);

		expect(client.liveProcesses(NAME)).toEqual([]);
	});

	it("kills another process that carries the job dir even when it is not the recorded pid", async () => {
		const { backend, client, job } = await started();
		client.addProcess(NAME, { pid: 901, pgid: 901, args: `node x ${DIR}` });

		await backend.cancelJob(job);

		expect(client.liveProcesses(NAME)).toEqual([]);
	});

	it("keeps escalating and throws when a process survives SIGKILL", async () => {
		const { backend, client, job } = await started();
		client.setKillBehavior("immortal");

		await expect(backend.cancelJob(job)).rejects.toThrow("did not exit");
	});
});

describe("a cancel racing a relaunch", () => {
	it("is honoured: the wrapper exits on the marker and the launch reports cancelled", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			if (command.detached) client.putFile(NAME, `${DIR}/cancelled`, "1");
			return run(ref, command);
		};

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			JobCancelledError,
		);

		expect(client.liveProcesses(NAME)).toEqual([]);
	});
});
