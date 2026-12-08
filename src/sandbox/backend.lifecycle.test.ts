import { describe, expect, it, vi } from "vitest";
import { SET_IF_HELD } from "../feedback/kv-scripts.js";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import {
	LAUNCH_WRAPPER,
	LaunchError,
	RESUME_CLEANUP,
	SandboxBackend,
	sandboxNameOf,
} from "./backend.js";
import { createFakeSandboxClient } from "./fake-client.js";
import { jobDirOf, liveJobs, lockKey, SBX_INDEX, sbxKey } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const MIN = 60_000;
const HOUR = 60 * MIN;
const DIR = jobDirOf(ROOT, "r1");
const WRAPPER_ARGS = [
	"bash",
	"-c",
	LAUNCH_WRAPPER,
	"--",
	DIR,
	"420",
	"e",
	ROOT,
];

const sbxRecord = async (kv: { get(k: string): Promise<string | null> }) =>
	JSON.parse((await kv.get(sbxKey(NAME))) ?? "{}");

const bareJob = (
	slot: Awaited<ReturnType<SandboxBackend["acquireSlot"]>>,
	startedAt = 0,
) => ({ runId: "r1", slot, commandId: null, pid: null, startedAt });

describe("acquireSlot", () => {
	it("re-acquiring the same run after the session ended admits it on a live session", async () => {
		const { backend, client, kv } = createHarness();
		const first = await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);

		const again = await backend.acquireSlot(runInput("r1"));

		expect(again.sessionId).not.toBe(first.sessionId);
		expect(client.sessionsCreated(NAME)).toBe(2);
		expect(
			JSON.parse((await kv.get("run-slot:r1")) ?? "{}").slot.sessionId,
		).toBe(again.sessionId);
	});

	it("re-acquiring a run whose session is still live returns the stored slot", async () => {
		const { backend, client } = createHarness();
		const first = await backend.acquireSlot(runInput("r1"));

		const again = await backend.acquireSlot(runInput("r1"));

		expect(again).toEqual(first);
		expect(client.sessionsCreated(NAME)).toBe(1);
	});

	it("re-admits when the run-slot record is corrupt and reports it", async () => {
		const { backend, kv, events } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		await kv.set("run-slot:r1", "{not json");

		const slot = await backend.acquireSlot(runInput("r1"));

		expect(slot.runId).toBe("r1");
		expect(events).toContainEqual({ type: "run_record_corrupt", runId: "r1" });
	});

	it("re-admits when another session is the running one", async () => {
		const { backend, client } = createHarness();
		const first = await backend.acquireSlot(runInput("r1"));
		const woken = client.wakeSession(NAME);

		const second = await backend.acquireSlot(runInput("r2"));

		expect(woken.sessionId).not.toBe(first.sessionId);
		expect(second.sessionId).toBe(woken.sessionId);
	});

	it("stamps last_job_end at admission so a long-idle sandbox is not reaped before the job launches", async () => {
		const { backend, kv, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.releaseSlot(slot);
		time.now += 20 * MIN;

		await backend.acquireSlot(runInput("r2"));

		expect((await sbxRecord(kv)).lastJobEnd).toBe(time.now);
	});

	it("does not list processes while the session is young", async () => {
		const { backend, client } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		client.failListCommands(new Error("ps failed"));

		await expect(backend.acquireSlot(runInput("r2"))).resolves.toBeDefined();
	});

	it("indexes the sandbox before the start is written", async () => {
		const { backend, kv, client } = createHarness();
		client.failListCommands(new Error("ps failed"));

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			"ps failed",
		);

		expect(await kv.zrangebyscore(SBX_INDEX, "-inf", "+inf")).toEqual([NAME]);
		expect((await sbxRecord(kv)).state).toBe("stopped");
	});

	it("stops the session it started when it cannot read the process list", async () => {
		const { backend, client, kv } = createHarness();
		client.failListCommands(new Error("ps failed"));

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow();

		expect(client.stopCalls()).toEqual([NAME]);
		expect(await kv.get(lockKey(NAME))).toBeNull();
	});

	it("proceeds and reports it when the resume cleanup script fails", async () => {
		const { backend, client, events } = createHarness();
		client.failCommand("bash", 2, "\u001b[31mrm: cannot remove\u0007");

		const slot = await backend.acquireSlot(runInput("r1"));

		expect(slot.sandbox).toBe(NAME);
		expect(client.stopCalls()).toEqual([]);
		expect(events).toContainEqual({
			type: "sandbox_cleanup_failed",
			sandbox: NAME,
			exitCode: 2,
			detail: "rm: cannot remove",
		});
	});

	it("writes the job heartbeat before the admission record", async () => {
		const { deps, kv, client } = createHarness();
		const original = kv.eval.bind(kv);
		const heartbeatAtRecordWrite: string[][] = [];
		kv.eval = async (script, keys, args) => {
			if (script === SET_IF_HELD && String(args[1]).includes('"running"'))
				heartbeatAtRecordWrite.push(
					await kv.zrangebyscore(`jobs:${NAME}`, "-inf", "+inf"),
				);
			return original(script, keys, args);
		};
		const backend = new SandboxBackend({ ...deps, client });

		await backend.acquireSlot(runInput("r1"));

		expect(heartbeatAtRecordWrite.at(-1)).toEqual(["r1"]);
	});

	it("resets to stopped and releases the lock when getOrCreate throws", async () => {
		const { deps, kv, client } = createHarness();
		const failing = {
			...client,
			getOrCreate: async () => {
				throw new Error("create failed");
			},
		};
		const backend = new SandboxBackend({ ...deps, client: failing });

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			"create failed",
		);

		expect((await sbxRecord(kv)).state).toBe("stopped");
		expect(await kv.get(lockKey(NAME))).toBeNull();
	});

	it("keeps the original error when the reset write also fails", async () => {
		const { deps, kv, client } = createHarness();
		const failing = {
			...client,
			getOrCreate: async () => {
				const original = kv.eval.bind(kv);
				kv.eval = async (script, keys, args) => {
					if (script === SET_IF_HELD) throw new Error("redis down");
					return original(script, keys, args);
				};
				throw new Error("create failed");
			},
		};
		const backend = new SandboxBackend({ ...deps, client: failing });

		const error = await backend.acquireSlot(runInput("r1")).catch((e) => e);

		expect(error.message).toBe("create failed");
		expect(error.cause.message).toBe("redis down");
	});

	it("a throwing event sink does not break admission", async () => {
		const spy = vi.spyOn(console, "error").mockImplementation(() => {});
		const { backend } = createHarness({
			emit: () => {
				throw new Error("sink down");
			},
		});

		await expect(backend.acquireSlot(runInput("r1"))).resolves.toBeDefined();
		expect(spy).toHaveBeenCalled();
		spy.mockRestore();
	});
});

describe("resume cleanup", () => {
	it("runs on a fresh session and is skipped while a job process is live", async () => {
		const first = createHarness();
		await first.backend.acquireSlot(runInput("r1"));
		expect(
			first.client.commandLog().filter((command) => command.cmd === "bash"),
		).toHaveLength(1);

		const second = createHarness();
		const crashed = await second.client.getOrCreate(NAME, { timeoutMs: 1 });
		await second.client.run(crashed, {
			cmd: "setsid",
			args: WRAPPER_ARGS,
			detached: true,
		});
		await second.backend.acquireSlot(runInput("r2"));

		expect(
			second.client.commandLog().filter((command) => command.cmd === "bash"),
		).toEqual([]);
	});

	it("cleans the cache, locks, jobs, tmp and run directories from the shared layout", async () => {
		const { backend, client } = createHarness();

		await backend.acquireSlot(runInput("r1"));

		const cleanup = client.commandLog().find((c) => c.cmd === "bash");
		expect(cleanup?.args?.slice(3)).toEqual([
			`${ROOT}/git/7.git`,
			`${ROOT}/locks`,
			`${ROOT}/jobs`,
			`${ROOT}/tmp`,
			`${ROOT}/run`,
		]);
		expect(RESUME_CLEANUP).toContain("-mindepth 1 -delete");
	});
});

describe("startJob verification", () => {
	it("writes input.json, launches under setsid and emits job_start once, not on adoption", async () => {
		const { backend, client, events } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));

		await backend.startJob(slot, jobInput("r1"));
		await backend.startJob(slot, jobInput("r1"));

		expect(
			JSON.parse(client.getFile(NAME, `${DIR}/input.json`) ?? "{}").runId,
		).toBe("r1");
		expect(
			client
				.commandLog()
				.filter((c) => c.detached)
				.map((c) => c.cmd),
		).toEqual(["setsid"]);
		expect(events.filter((e) => e.type === "job_start")).toHaveLength(1);
	});

	it("reports the launch-error file the wrapper leaves for a missing tool", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.setLaunchMode("errorFile");

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			"flock is missing",
		);
	});

	it("throws with the launch log tail when nothing starts", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.setLaunchMode("silentFailure");

		const error = await backend.startJob(slot, jobInput("r1")).catch((e) => e);

		expect(error).toBeInstanceOf(LaunchError);
		expect(error.message).toContain("bash: boom");
		expect(error.message).toContain("did not start within");
	});

	it("fails on a mkdir that exits non-zero", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.failCommand("mkdir", 1, "Permission denied");

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			"Permission denied",
		);
	});

	it("waits for a pid file that shows up one read late", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.delayPidFile(true);

		const job = await backend.startJob(slot, jobInput("r1"));

		expect(job.pid).not.toBeNull();
	});

	it("resets startedAt when it relaunches", async () => {
		const { backend, client, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const first = await backend.startJob(slot, jobInput("r1"));
		client.killProcessesMatching(NAME, DIR);
		client.putFile(NAME, `${DIR}/pid`, "");
		time.now += 5 * MIN;

		const second = await backend.startJob(slot, jobInput("r1"));

		expect(second.startedAt).toBe(time.now);
		expect(second.startedAt).toBeGreaterThan(first.startedAt);
	});
});

describe("job bundle", () => {
	const bytes = new TextEncoder().encode("bundle-v1");

	it("rewrites an entry file whose hash differs and leaves a matching one alone", async () => {
		const { backend, client } = createHarness({
			bundle: { content: async () => bytes },
		});
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${ROOT}/bin/job-test.mjs`, "tampered");

		await backend.startJob(slot, jobInput("r1"));

		expect(client.getFile(NAME, `${ROOT}/bin/job-test.mjs`)).toBe("bundle-v1");
		const installs = () =>
			client.commandLog().filter((c) => c.cmd === "mv").length;
		const before = installs();
		const second = await backend.acquireSlot(runInput("r2"));
		await backend.startJob(second, jobInput("r2"));
		expect(installs()).toBe(before);
	});
});

describe("pollJob", () => {
	const status = (state: string) =>
		JSON.stringify({
			state,
			startedAt: "2026-12-05T12:00:00.000Z",
			updatedAt: "2026-12-05T12:00:01.000Z",
		});

	it("a final status with no live process is still done", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.killProcessesMatching(NAME, DIR);
		client.putFile(NAME, `${DIR}/status.json`, status("done"));

		expect((await backend.pollJob(job)).state).toBe("done");
	});

	it("a job with no pid yet is running inside the launch grace window and failed after it", async () => {
		const { backend, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = bareJob(slot, time.now);

		expect((await backend.pollJob(job)).state).toBe("running");

		time.now += 31_000;
		expect((await backend.pollJob(job)).state).toBe("failed");
	});

	it("extends the session once a minute at most", async () => {
		const { deps, client, time } = createHarness();
		const extend = vi.fn(async () => {});
		const backend = new SandboxBackend({
			...deps,
			client: { ...client, extendTimeout: extend },
		});
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));

		await backend.pollJob(job);
		time.now += 30_000;
		await backend.pollJob(job);
		expect(extend).toHaveBeenCalledTimes(1);

		time.now += 31_000;
		await backend.pollJob(job);
		expect(extend).toHaveBeenCalledTimes(2);
	});

	it("keeps polling when the extension fails, reports it, and still extends without a run record", async () => {
		const { deps, client, kv, events } = createHarness();
		const extend = vi
			.fn()
			.mockRejectedValueOnce(new Error("quota"))
			.mockResolvedValue(undefined);
		const backend = new SandboxBackend({
			...deps,
			client: { ...client, extendTimeout: extend },
		});
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));

		expect((await backend.pollJob(job)).state).toBe("running");
		expect(events).toContainEqual({
			type: "sandbox_extend_failed",
			runId: "r1",
			errorName: "Error",
		});

		await kv.del("run-slot:r1");
		await backend.pollJob(job);
		expect(extend).toHaveBeenCalledTimes(2);
	});
});

describe("cancelJob", () => {
	it("escalates from TERM to KILL when the job ignores TERM", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.setKillBehavior("ignoreTerm");

		await backend.cancelJob(job);

		const signals = client
			.commandLog()
			.filter((c) => c.cmd === "kill")
			.map((c) => c.args?.[0]);
		expect(signals).toEqual(["-TERM", "-KILL"]);
		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("throws when the process survives both signals", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.setKillBehavior("immortal");

		await expect(backend.cancelJob(job)).rejects.toThrow("did not exit");
	});

	it("a wrapper that starts after the cancel exits at the marker", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.deferLaunches(true);
		await client.run(slot, {
			cmd: "setsid",
			args: WRAPPER_ARGS,
			detached: true,
		});

		await backend.cancelJob(bareJob(slot));
		client.runDeferredLaunches(NAME);

		expect(client.liveProcesses(NAME)).toHaveLength(0);
		expect(client.hasFile(NAME, `${DIR}/pid`)).toBe(true);
	});

	it("kills a launched process whose pid file is not visible yet", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.delayPidFile(true);
		await client.run(slot, {
			cmd: "setsid",
			args: WRAPPER_ARGS,
			detached: true,
		});
		expect(client.liveProcesses(NAME)).toHaveLength(1);

		await backend.cancelJob(bareJob(slot));

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("waits briefly for the pid file when nothing is listed yet", async () => {
		const { backend, client, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const before = time.now;

		await backend.cancelJob(bareJob(slot));

		expect(time.now - before).toBeGreaterThanOrEqual(1000);
		expect(client.hasFile(NAME, `${DIR}/cancelled`)).toBe(true);
	});
});

describe("releaseSlot", () => {
	it("cancels from the slot when the run record is missing", async () => {
		const { backend, client, kv } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));
		await kv.del("run-slot:r1");

		await backend.releaseSlot(slot);

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("cancels from the slot when the run record is corrupt", async () => {
		const { backend, client, kv, events } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));
		await kv.set("run-slot:r1", "garbage");

		await backend.releaseSlot(slot);

		expect(client.liveProcesses(NAME)).toHaveLength(0);
		expect(events).toContainEqual({ type: "run_record_corrupt", runId: "r1" });
	});
});

describe("liveness", () => {
	it("does not count a process whose args only have the job dir as a prefix", async () => {
		const { backend, client, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await client.run(slot, {
			cmd: "setsid",
			args: [
				"bash",
				"-c",
				LAUNCH_WRAPPER,
				"--",
				`${DIR}-evil`,
				"420",
				"e",
				ROOT,
			],
			detached: true,
		});
		time.now += 23.5 * HOUR;

		const next = await backend.acquireSlot(runInput("r2"));

		expect(next.sessionId).not.toBe(slot.sessionId);
	});

	it("does not count a process with the right dir and a different pid", async () => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));

		const polled = await backend.pollJob({ ...job, pid: 4242 });

		expect(polled.state).toBe("failed");
	});

	it("reads stale entries before fresh ones", async () => {
		const { kv } = createHarness();
		const calls: (string | number)[] = [];
		const original = kv.zrangebyscore.bind(kv);
		kv.zrangebyscore = async (key, min, max) => {
			calls.push(min);
			return original(key, min, max);
		};

		await liveJobs(
			{
				kv,
				client: createFakeSandboxClient(),
				clock: () => Date.UTC(2026, 11, 5, 12),
				root: ROOT,
			},
			NAME,
			null,
		);

		expect(calls[0]).toBe("-inf");
	});
});

describe("launch wrapper text", () => {
	it("checks the cancel marker only after writing the pid file and reports missing tools", () => {
		const pidAt = LAUNCH_WRAPPER.indexOf("pid.tmp");
		const cancelAt = LAUNCH_WRAPPER.indexOf("cancelled");
		expect(pidAt).toBeGreaterThan(-1);
		expect(cancelAt).toBeGreaterThan(pidAt);
		expect(LAUNCH_WRAPPER).toContain("launch-error");
	});
});
