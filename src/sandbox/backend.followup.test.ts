import { describe, expect, it } from "vitest";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import {
	LaunchError,
	SandboxBackend,
	SandboxBusyError,
	sandboxNameOf,
} from "./backend.js";
import { jobDirOf, sbxKey } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const DIR = jobDirOf(ROOT, "r1");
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

describe("an oversized launch-error file", () => {
	it("reads as absent, so the wait ends in the launch log error and not a size error", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.setLaunchMode("errorFile", "x".repeat(2000));

		const error = await backend.startJob(slot, jobInput("r1")).catch((e) => e);

		expect(error).toBeInstanceOf(LaunchError);
		expect(error.message).toContain("did not start within");
	});
});

describe("the recorded pid", () => {
	it("comes from the process listing and survives a rewritten pid file on retry", async () => {
		const { backend, client, slot, job } = await started();
		const live = client.liveProcesses(NAME)[0];
		expect(job.pid).toBe(live?.pid);
		client.putFile(NAME, `${DIR}/pid`, "999999\n");

		const retry = await backend.startJob(slot, jobInput("r1"));

		expect(retry.pid).toBe(live?.pid);
		await expect(backend.pollJob(retry)).resolves.toMatchObject({
			state: "running",
		});
		await backend.cancelJob(retry);
		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("is taken from the listing when the file value names a listed wrapper and no record exists", async () => {
		const { backend, client, kv, slot } = await started();
		const live = client.liveProcesses(NAME)[0];
		await kv.del("run-slot:r1");

		const adopted = await backend.startJob(slot, jobInput("r1"));

		expect(adopted.pid).toBe(live?.pid);
	});

	it("stays unknown when the file value is not a listed wrapper of the job", async () => {
		const { backend, client, kv, slot } = await started();
		await kv.del("run-slot:r1");
		client.putFile(NAME, `${DIR}/pid`, "999999\n");

		const adopted = await backend.startJob(slot, jobInput("r1"));

		expect(adopted.pid).toBeNull();
	});

	it("is the new wrapper when the old one is gone and the file was forged", async () => {
		const { backend, client, slot, job } = await started();
		client.killProcessesMatching(NAME, DIR);
		client.putFile(NAME, `${DIR}/pid`, "424242\n");

		const retry = await backend.startJob(slot, jobInput("r1"));

		expect(retry.pid).not.toBe(job.pid);
		expect(retry.pid).toBe(client.liveProcesses(NAME)[0]?.pid);
	});
});

describe("cancelJob under failure", () => {
	it("still signals the job when the dir or marker cannot be written, then reports the failure", async () => {
		const { backend, client, job } = await started();
		client.failCommand("mkdir", 1, "read-only file system");

		await expect(backend.cancelJob(job)).rejects.toThrow("read-only");

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("still signals the job when the marker write throws", async () => {
		const { deps, client, backend, job } = await started();
		const failing = new SandboxBackend({
			...deps,
			client: {
				...client,
				writeFiles: async (ref, files) => {
					if (files[0]?.path.endsWith("/cancelled"))
						throw new Error("disk full");
					return client.writeFiles(ref, files);
				},
			},
		});
		void backend;

		await expect(failing.cancelJob(job)).rejects.toThrow("disk full");

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("keeps escalating while a child in the job's process group outlives the leader", async () => {
		const { backend, client, job } = await started();
		const leader = client.liveProcesses(NAME)[0];
		client.addProcess(NAME, {
			pid: 777,
			pgid: leader?.pgid ?? 0,
			args: "sleep 999",
			ignoresTerm: true,
		});

		await backend.cancelJob(job);

		const signals = client
			.commandLog()
			.filter((c) => c.cmd === "kill")
			.map((c) => c.args?.[0]);
		expect(signals).toEqual(["-TERM", "-KILL"]);
		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("throws when a child in the group survives KILL", async () => {
		const { backend, client, job } = await started();
		const leader = client.liveProcesses(NAME)[0];
		client.addProcess(NAME, {
			pid: 777,
			pgid: leader?.pgid ?? 0,
			args: "sleep 999",
			immortal: true,
		});

		await expect(backend.cancelJob(job)).rejects.toThrow("did not exit");
	});
});

describe("a relaunch", () => {
	it("leaves clearing the previous attempt's outputs to the wrapper under its lock", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${DIR}/status.json`, DONE);
		client.putFile(NAME, `${DIR}/findings.json`, "{}");
		client.putFile(NAME, `${DIR}/launch-error.old`, "old");
		client.putFile(NAME, `${DIR}/pid`, "garbage");

		const job = await backend.startJob(slot, jobInput("r1"));

		expect(client.commandLog().some((command) => command.cmd === "rm")).toBe(
			false,
		);
		for (const name of ["status.json", "findings.json", "launch-error.old"])
			expect(client.hasFile(NAME, `${DIR}/${name}`)).toBe(false);
		await expect(backend.pollJob(job)).resolves.toMatchObject({
			state: "running",
		});
	});
});

describe("admission over an existing session", () => {
	it("does not stop a shared session it did not create when the process list fails", async () => {
		const { backend, client, kv } = createHarness();
		await client.getOrCreate(NAME, { timeoutMs: 1 });
		client.failListCommands(new Error("ps failed"));

		const error = await backend.acquireSlot(runInput("r1")).catch((e) => e);

		expect(error).toBeInstanceOf(SandboxBusyError);
		expect(error.cause.message).toBe("ps failed");
		expect(client.stopCalls()).toEqual([]);
		expect((await client.currentSession(NAME))?.status).toBe("running");
		expect(JSON.parse((await kv.get(sbxKey(NAME))) ?? "{}").state).toBe(
			"stopped",
		);
	});

	it("does stop a session it just created when the process list fails", async () => {
		const { backend, client } = createHarness();
		client.failListCommands(new Error("ps failed"));

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			"ps failed",
		);

		expect(client.stopCalls()).toEqual([NAME]);
	});
});

describe("pollJob status file branches", () => {
	it("fails a job whose status file is larger than the cap", async () => {
		const { backend, client, job } = await started();
		client.putFile(NAME, `${DIR}/status.json`, "x".repeat(70 * 1024));

		const polled = await backend.pollJob(job);

		expect(polled).toMatchObject({
			state: "failed",
			error: "status.json is too large",
		});
	});

	it("fails a job whose status file is not JSON", async () => {
		const { backend, client, job } = await started();
		client.putFile(NAME, `${DIR}/status.json`, "{not json");

		const polled = await backend.pollJob(job);

		expect(polled).toMatchObject({
			state: "failed",
			error: "invalid status.json: not JSON",
		});
	});
});
