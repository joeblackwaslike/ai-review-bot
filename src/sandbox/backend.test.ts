import { execFileSync } from "node:child_process";
import { describe, expect, it } from "vitest";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import {
	JobCancelledError,
	LAUNCH_WRAPPER,
	SandboxBusyError,
	sandboxNameOf,
} from "./backend.js";
import { SessionEndedError } from "./client.js";
import { jobDirOf, sbxKey } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const HOUR = 3_600_000;

describe("acquireSlot", () => {
	it("get-or-create after a crash re-finds the sandbox", async () => {
		const { backend, client } = createHarness();
		const crashed = await client.getOrCreate(NAME, { timeoutMs: 1 });

		const slot = await backend.acquireSlot(runInput("r1"));

		expect(client.sessionsCreated(NAME)).toBe(1);
		expect(slot.sessionId).toBe(crashed.sessionId);
	});

	it("returns the same slot when a retry re-enters with the same run id", async () => {
		const { backend, client } = createHarness();

		const first = await backend.acquireSlot(runInput("r1"));
		const second = await backend.acquireSlot(runInput("r1"));

		expect(second).toEqual(first);
		expect(client.sessionsCreated(NAME)).toBe(1);
	});

	it("shares one running session between concurrent runs of a repo", async () => {
		const { backend, client } = createHarness();

		const a = await backend.acquireSlot(runInput("r1"));
		const b = await backend.acquireSlot(runInput("r2"));

		expect(b.sessionId).toBe(a.sessionId);
		expect(client.sessionsCreated(NAME)).toBe(1);
	});

	it("waits for a transition in progress and gives up as busy", async () => {
		const { backend, kv, time } = createHarness();
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ state: "stopping", updatedAt: time.now }),
		);

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toBeInstanceOf(
			SandboxBusyError,
		);
	});

	it("repairs a transition whose owner crashed long ago", async () => {
		const { backend, kv, time, client } = createHarness();
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ state: "starting", updatedAt: time.now - 10 * 60_000 }),
		);

		const slot = await backend.acquireSlot(runInput("r1"));

		expect(slot.sandbox).toBe(NAME);
		expect(client.sessionsCreated(NAME)).toBe(1);
	});

	it("refuses an untrusted run and a run id that could escape the jobs directory", async () => {
		const { backend } = createHarness();

		await expect(
			backend.acquireSlot({ ...runInput("r1"), trust: "untrusted" }),
		).rejects.toThrow("untrusted");
		await expect(backend.acquireSlot(runInput("../x"))).rejects.toThrow(
			"invalid run id",
		);
	});

	it("starts a new session when the platform ended the old one", async () => {
		const { backend, client } = createHarness();
		const first = await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);

		const second = await backend.acquireSlot(runInput("r2"));

		expect(second.sessionId).not.toBe(first.sessionId);
		expect(client.sessionsCreated(NAME)).toBe(2);
	});
});

describe("startJob", () => {
	it("a duplicate launch exits and the retry adopts the live job", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const first = await backend.startJob(slot, jobInput("r1"));
		const dir = jobDirOf(ROOT, "r1");

		await client.run(slot, {
			cmd: "setsid",
			args: ["bash", "-c", LAUNCH_WRAPPER, "--", dir, "420", "e", ROOT],
			detached: true,
		});
		const retry = await backend.startJob(slot, jobInput("r1"));

		expect(client.liveProcesses(NAME)).toHaveLength(1);
		expect(retry.pid).toBe(first.pid);
		expect(
			client.commandLog().filter((command) => command.detached),
		).toHaveLength(2);
	});

	it("relaunch only when pid file absent and lock free", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const dir = jobDirOf(ROOT, "r1");
		const launches = () =>
			client.commandLog().filter((command) => command.detached).length;

		await backend.startJob(slot, jobInput("r1"));
		expect(launches()).toBe(1);

		client.killProcessesMatching(NAME, dir);
		client.putFile(
			NAME,
			`${dir}/status.json`,
			JSON.stringify({
				state: "done",
				startedAt: "2026-12-05T12:00:00.000Z",
				updatedAt: "2026-12-05T12:00:01.000Z",
			}),
		);
		await backend.startJob(slot, jobInput("r1"));
		expect(launches()).toBe(1);

		client.putFile(NAME, `${dir}/pid`, "");
		await backend.startJob(slot, jobInput("r1"));
		expect(launches()).toBe(2);
		expect(client.liveProcesses(NAME)).toHaveLength(1);
	});

	it("a relaunch that finds the lock held exits without a second process", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));
		client.putFile(NAME, `${jobDirOf(ROOT, "r1")}/pid`, "");

		await backend.startJob(slot, jobInput("r1"));

		expect(client.liveProcesses(NAME)).toHaveLength(1);
	});

	it("honours a cancel marker left before the launch and reports the job as cancelled", async () => {
		const { backend, client, events } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${jobDirOf(ROOT, "r1")}/cancelled`, "1");

		await expect(backend.startJob(slot, jobInput("r1"))).rejects.toThrow(
			JobCancelledError,
		);

		expect(client.liveProcesses(NAME)).toEqual([]);
		expect(events.some((event) => event.type === "job_start")).toBe(false);
	});

	it("treats a hostile pid file as absent", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${jobDirOf(ROOT, "r1")}/pid`, "1; rm -rf /");

		const job = await backend.startJob(slot, jobInput("r1"));

		expect(job.pid).not.toBeNull();
		expect(client.liveProcesses(NAME)).toHaveLength(1);
	});

	it("rejects an input whose run id differs from the slot", async () => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));

		await expect(backend.startJob(slot, jobInput("r2"))).rejects.toThrow(
			"run id mismatch",
		);
	});

	it("uploads the job bundle when it is missing", async () => {
		const content = async () => new TextEncoder().encode("bundle");
		const { backend, client } = createHarness({ bundle: { content } });
		const slot = await backend.acquireSlot(runInput("r1"));

		await backend.startJob(slot, jobInput("r1"));

		expect(client.hasFile(NAME, `${ROOT}/bin/job-test.mjs`)).toBe(true);
	});
});

describe("pollJob", () => {
	const status = (state: string) =>
		JSON.stringify({
			state,
			startedAt: "2026-12-05T12:00:00.000Z",
			updatedAt: "2026-12-05T12:00:01.000Z",
		});

	it("reports running while the process lives and no status file exists", async () => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));

		expect((await backend.pollJob(job)).state).toBe("running");
	});

	it("passes through a final status", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.putFile(NAME, `${jobDirOf(ROOT, "r1")}/status.json`, status("done"));

		expect((await backend.pollJob(job)).state).toBe("done");
	});

	it("fails a job whose process died without a final status", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.killProcessesMatching(NAME, jobDirOf(ROOT, "r1"));

		expect((await backend.pollJob(job)).state).toBe("failed");
	});

	it("fails a job whose status file does not match the schema, with a short reason", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.putFile(
			NAME,
			`${jobDirOf(ROOT, "r1")}/status.json`,
			'{"state":"approved"}',
		);

		const polled = await backend.pollJob(job);

		expect(polled.state).toBe("failed");
		expect(polled.error).toBe(
			"invalid status.json: state, startedAt, updatedAt",
		);
	});

	it("keeps the heartbeat fresh while the job lives", async () => {
		const { backend, kv, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		time.now += 120_000;

		await backend.pollJob(job);

		const fresh = await kv.zrangebyscore(
			`jobs:${NAME}`,
			Math.floor((time.now - 1000) / 1000),
			"+inf",
		);
		expect(fresh).toEqual(["r1"]);
	});

	it("session rotation never wakes a stopped sandbox", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.endSession(NAME);
		const sessions = client.sessionsCreated(NAME);

		const polled = await backend.pollJob(job);
		await backend.cancelJob(job);
		await expect(backend.collect(job)).rejects.toBeInstanceOf(
			SessionEndedError,
		);

		expect(polled.state).toBe("failed");
		expect(client.sessionsCreated(NAME)).toBe(sessions);
	});

	it("rotates a session near the platform cap only when no job is live", async () => {
		const { backend, client, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));
		time.now += 23.5 * HOUR;

		await expect(backend.acquireSlot(runInput("r2"))).rejects.toBeInstanceOf(
			SandboxBusyError,
		);
		expect(client.sessionsCreated(NAME)).toBe(1);

		await backend.releaseSlot(slot);
		const next = await backend.acquireSlot(runInput("r2"));

		expect(client.stopCalls()).toEqual([NAME]);
		expect(next.sessionId).not.toBe(slot.sessionId);
	});
});

describe("collect, cancelJob and releaseSlot", () => {
	it("returns the findings bytes and rejects a missing file", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		await expect(backend.collect(job)).rejects.toThrow("missing");
		client.putFile(NAME, `${jobDirOf(ROOT, "r1")}/findings.json`, '{"a":1}');

		expect(new TextDecoder().decode(await backend.collect(job))).toBe(
			'{"a":1}',
		);
	});

	it("cancelJob kills the process group and is idempotent", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));

		await backend.cancelJob(job);
		await backend.cancelJob(job);

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("releaseSlot cancels the job, clears the registry and stamps last_job_end", async () => {
		const { backend, client, kv, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));

		await backend.releaseSlot(slot);
		await backend.releaseSlot(slot);

		expect(client.liveProcesses(NAME)).toHaveLength(0);
		expect(await kv.zrangebyscore(`jobs:${NAME}`, "-inf", "+inf")).toEqual([]);
		const record = JSON.parse((await kv.get(sbxKey(NAME))) ?? "{}");
		expect(record.lastJobEnd).toBe(time.now);
		expect(await kv.get("run-slot:r1")).toBeNull();
	});
});

describe("stale heartbeats", () => {
	it("a live command with stale heartbeats is never dropped at admission", async () => {
		const { backend, kv, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));
		time.now += 23.5 * HOUR;

		await expect(backend.acquireSlot(runInput("r2"))).rejects.toBeInstanceOf(
			SandboxBusyError,
		);

		expect(await kv.zrangebyscore(`jobs:${NAME}`, "-inf", "+inf")).toContain(
			"r1",
		);
	});

	it("a failing command listing is uncertain, never dead", async () => {
		const { backend, client, kv, time } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		await backend.startJob(slot, jobInput("r1"));
		time.now += 23.5 * HOUR;
		client.failListCommands(new Error("listing unavailable"));

		await expect(backend.acquireSlot(runInput("r2"))).rejects.toThrow(
			"listing unavailable",
		);

		expect(await kv.zrangebyscore(`jobs:${NAME}`, "-inf", "+inf")).toContain(
			"r1",
		);
	});
});

describe("launch wrapper", () => {
	it("is valid bash", () => {
		expect(() =>
			execFileSync("bash", ["-n", "-c", LAUNCH_WRAPPER], { stdio: "pipe" }),
		).not.toThrow();
	});
});

describe("untrusted input validation", () => {
	it.each([
		".",
		"..",
		"../x",
		"a/b",
		"",
	])("rejects the run id %j in every method", async (runId) => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		const badSlot = { ...slot, runId };
		const badJob = { ...job, runId };

		await expect(backend.acquireSlot(runInput(runId))).rejects.toThrow(
			"invalid run id",
		);
		await expect(backend.startJob(badSlot, jobInput("r1"))).rejects.toThrow(
			"invalid run id",
		);
		await expect(backend.pollJob(badJob)).rejects.toThrow("invalid run id");
		await expect(backend.collect(badJob)).rejects.toThrow("invalid run id");
		await expect(backend.cancelJob(badJob)).rejects.toThrow("invalid run id");
		await expect(backend.releaseSlot(badSlot)).rejects.toThrow(
			"invalid run id",
		);
	});

	it.each([
		0,
		-1,
		1.5,
		Number.NaN,
		2 ** 60,
	])("rejects the repo id %s", async (repoId) => {
		const { backend } = createHarness();

		await expect(backend.acquireSlot(runInput("r1", repoId))).rejects.toThrow(
			"invalid repo id",
		);
	});
});

describe("an unreliable process list", () => {
	it("does not run resume cleanup when the listing fails", async () => {
		const { backend, client } = createHarness();
		await client.getOrCreate(NAME, { timeoutMs: 1 });
		client.failListCommands(new Error("ps failed"));

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toMatchObject({
			name: "SandboxBusyError",
			cause: { message: "ps failed" },
		});

		expect(
			client.commandLog().filter((command) => command.cmd === "bash"),
		).toEqual([]);
	});

	it("lets pollJob and cancelJob fail instead of reading no processes as a dead job", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.failListCommands(new Error("ps failed"));

		await expect(backend.pollJob(job)).rejects.toThrow("ps failed");
		await expect(backend.cancelJob(job)).rejects.toThrow("ps failed");

		expect(client.liveProcesses(NAME)).toHaveLength(1);
	});
});
