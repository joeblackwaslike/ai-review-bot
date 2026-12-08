import { describe, expect, it, vi } from "vitest";
import { createHarness, jobInput, ROOT, runInput } from "./backend.fake.js";
import { LAUNCH_WRAPPER, LaunchError, sandboxNameOf } from "./backend.js";
import { jobDirOf, sandboxRoot } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const DIR = jobDirOf(ROOT, "r1");

async function started() {
	const harness = createHarness();
	const slot = await harness.backend.acquireSlot(runInput("r1"));
	const job = await harness.backend.startJob(slot, jobInput("r1"));
	return { ...harness, slot, job };
}

describe("cancelJob distrusts the pid file", () => {
	it("still kills the job when the pid file was rewritten to a bogus value", async () => {
		const { backend, client, job } = await started();
		client.putFile(NAME, `${DIR}/pid`, "999999\n");

		await backend.cancelJob(job);

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("kills by job dir and process group when only the pid file names a pid", async () => {
		const { backend, client, slot } = await started();
		client.putFile(NAME, `${DIR}/pid`, "999999\n");

		await backend.cancelJob({
			runId: "r1",
			slot,
			commandId: null,
			pid: null,
			startedAt: 0,
		});

		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("never signals process group 1 or 0 and kills the process by pid instead", async () => {
		const { backend, client } = createHarness();
		const acquired = await backend.acquireSlot(runInput("r1"));
		client.addProcess(NAME, {
			pid: 500,
			pgid: 1,
			args: `node job.mjs ${DIR}`,
		});
		const job = {
			runId: "r1",
			slot: acquired,
			commandId: null,
			pid: null,
			startedAt: 0,
		};

		await backend.cancelJob(job);

		const targets = client
			.commandLog()
			.filter((c) => c.cmd === "kill")
			.map((c) => c.args?.[2]);
		expect(targets).toContain("500");
		expect(targets).not.toContain("-1");
		expect(targets).not.toContain("-0");
	});
});

describe("pollJob distrusts the pid file", () => {
	it("reports running while the real process lives, whatever the pid file says", async () => {
		const { backend, client, slot, time } = await started();
		client.putFile(NAME, `${DIR}/pid`, "999999\n");
		time.now += 60 * 60_000;

		const polled = await backend.pollJob({
			runId: "r1",
			slot,
			commandId: null,
			pid: null,
			startedAt: time.now - 31 * 60_000,
		});

		expect(polled.state).toBe("running");
	});
});

describe("a job that grows its pid file past the cap", () => {
	it("cannot stop cancel, release or poll from finishing", async () => {
		const { backend, client, slot, job } = await started();
		client.putFile(NAME, `${DIR}/pid`, "1".repeat(500));

		await expect(backend.pollJob(job)).resolves.toBeDefined();
		await expect(backend.cancelJob(job)).resolves.toBeUndefined();
		await expect(backend.releaseSlot(slot)).resolves.toBeUndefined();
		expect(client.liveProcesses(NAME)).toHaveLength(0);
	});

	it("does not stop a relaunch check from finishing", async () => {
		const { backend, client } = createHarness();
		const acquired = await backend.acquireSlot(runInput("r1"));
		client.putFile(NAME, `${DIR}/pid`, "1".repeat(500));

		await expect(
			backend.startJob(acquired, jobInput("r1")),
		).resolves.toBeDefined();
	});
});

describe("launch text", () => {
	it("strips ANSI sequences and control characters and caps the length", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.setLaunchMode(
			"silentFailure",
			`\u001b[31mred\u001b[0m\u0007bell\u0000nul\r\n${"x".repeat(5000)}`,
		);

		const error = await backend.startJob(slot, jobInput("r1")).catch((e) => e);

		expect(error).toBeInstanceOf(LaunchError);
		expect(error.message).toContain("redbellnul");
		const codes = [...error.message].map((c) => c.charCodeAt(0));
		expect(codes.some((c) => c < 9 || (c > 10 && c < 32) || c === 127)).toBe(
			false,
		);
		expect(error.message.length).toBeLessThan(700);
	});

	it("sanitizes the launch-error file too", async () => {
		const { backend, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.setLaunchMode("errorFile", "\u001b[1mflock gone\u0007");

		const error = await backend.startJob(slot, jobInput("r1")).catch((e) => e);

		expect(error.message).toContain("flock gone");
		expect(error.message).not.toContain("\u001b");
		expect(error.message).not.toContain("\u0007");
	});
});

describe("the wrapper's own stderr", () => {
	it("sends the job's stderr to job.err, not launch.log", () => {
		expect(LAUNCH_WRAPPER).toContain('exec 2>>"$JOBDIR/job.err"');
		expect(LAUNCH_WRAPPER.indexOf("job.err")).toBeGreaterThan(
			LAUNCH_WRAPPER.indexOf("cancelled"),
		);
	});
});

describe("an empty process listing", () => {
	it("is an error through the backend, not an empty answer", async () => {
		const { backend, client, job } = await started();
		client.setPsOutput("empty");

		await expect(backend.pollJob(job)).rejects.toThrow("no processes");
		await expect(backend.cancelJob(job)).rejects.toThrow("no processes");
	});
});

describe("sandboxRoot", () => {
	it("falls back to the default for an empty SANDBOX_ROOT", () => {
		vi.stubEnv("SANDBOX_ROOT", "");
		expect(sandboxRoot()).toBe("/vercel/sandbox/rb");

		vi.stubEnv("SANDBOX_ROOT", "/data/rb");
		expect(sandboxRoot()).toBe("/data/rb");

		vi.unstubAllEnvs();
		expect(sandboxRoot()).toBe("/vercel/sandbox/rb");
	});
});
