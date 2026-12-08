import { describe, expect, it } from "vitest";
import { createFakeSandboxClient } from "./fake-client.js";

const NAME = "rb-1";
const WRAPPER = [
	"bash",
	"-c",
	"script",
	"--",
	"/root/jobs/r1",
	"420",
	"entry",
	"/root",
];

async function fake() {
	const client = createFakeSandboxClient();
	const session = await client.getOrCreate(NAME, { timeoutMs: 1 });
	return { client, session };
}

describe("the fake client copies bytes", () => {
	it("does not alias the array passed to writeFiles", async () => {
		const { client, session } = await fake();
		const bytes = new Uint8Array([1, 2, 3]);
		await client.writeFiles(session, [{ path: "/f", content: bytes }]);

		bytes[0] = 9;

		expect(
			Array.from((await client.readFile(session, "/f", 10)) ?? []),
		).toEqual([1, 2, 3]);
	});

	it("does not alias the array readFile returns", async () => {
		const { client, session } = await fake();
		await client.writeFiles(session, [{ path: "/f", content: "abc" }]);
		const first = await client.readFile(session, "/f", 10);
		if (first) first[0] = 0;

		expect(
			new TextDecoder().decode(
				(await client.readFile(session, "/f", 10)) ?? undefined,
			),
		).toBe("abc");
	});
});

describe("the fake client matches the real one", () => {
	it("wakeSession ends the previous session and its processes", async () => {
		const { client, session } = await fake();
		client.addProcess(NAME, { pid: 50, pgid: 50, args: "node x" });

		const woken = client.wakeSession(NAME);

		expect(woken.sessionId).not.toBe(session.sessionId);
		expect(client.liveProcesses(NAME)).toEqual([]);
		await expect(client.listCommands(session)).rejects.toThrow();
	});

	it("failCommand('ps') makes listCommands throw", async () => {
		const { client, session } = await fake();
		client.failCommand("ps", 2, "no ps");

		await expect(client.listCommands(session)).rejects.toThrow(
			"ps exited with 2",
		);
	});

	it("a deferred launch runs only on the session that issued it", async () => {
		const { client, session } = await fake();
		client.deferLaunches(true);
		await client.run(session, { cmd: "setsid", args: WRAPPER, detached: true });
		client.endSession(NAME);
		await client.getOrCreate(NAME, { timeoutMs: 1 });

		client.runDeferredLaunches(NAME);

		expect(client.liveProcesses(NAME)).toEqual([]);
	});

	it("a deferred launch still runs on its own live session", async () => {
		const { client, session } = await fake();
		client.deferLaunches(true);
		await client.run(session, { cmd: "setsid", args: WRAPPER, detached: true });

		client.runDeferredLaunches(NAME);

		expect(client.liveProcesses(NAME)).toHaveLength(1);
	});

	it("a failed launch starts nothing and reports its exit through commandResult", async () => {
		const { client, session } = await fake();
		client.failLaunch(127, "setsid: not found");

		const started = await client.run(session, {
			cmd: "setsid",
			args: WRAPPER,
			detached: true,
		});

		expect(client.liveProcesses(NAME)).toEqual([]);
		expect(await client.commandResult(session, started.commandId)).toEqual({
			exitCode: 127,
			stderr: "setsid: not found",
		});
	});

	it("a healthy launch is still running according to commandResult", async () => {
		const { client, session } = await fake();
		const started = await client.run(session, {
			cmd: "setsid",
			args: WRAPPER,
			detached: true,
		});

		expect(await client.commandResult(session, started.commandId)).toEqual({
			exitCode: null,
			stderr: "",
		});
	});

	it("hideProcesses hides job processes from the next listings only", async () => {
		const { client, session } = await fake();
		await client.run(session, { cmd: "setsid", args: WRAPPER, detached: true });
		client.hideProcesses(1);

		const first = await client.listCommands(session);
		const second = await client.listCommands(session);

		expect(first).toHaveLength(1);
		expect(second).toHaveLength(2);
	});

	it("reports a finished command as finished, with its exit code and stderr", async () => {
		const { client, session } = await fake();
		client.failCommand("mkdir", 3, "denied");
		const done = await client.run(session, { cmd: "mkdir", args: ["x"] });

		expect(await client.commandResult(session, done.commandId)).toEqual({
			exitCode: 3,
			stderr: "denied",
		});
	});

	it("getOrCreate waits out a held pending session like the real client", async () => {
		const { client } = await fake();
		client.holdPending(NAME, 2);

		const info = await client.getOrCreate(NAME, { timeoutMs: 1 });

		expect(info.status).toBe("running");
		await expect(client.listCommands(info)).resolves.toBeDefined();
	});

	it("gives every process its own start time", async () => {
		const { client, session } = await fake();
		await client.run(session, { cmd: "setsid", args: WRAPPER, detached: true });
		client.addProcess(NAME, { pid: 5, pgid: 5, args: "sleep 9" });

		const listed = await client.listCommands(session);
		const starts = listed.map((p) => p.startedAt);

		expect(new Set(starts).size).toBe(starts.length);
	});

	it("reusePid replaces the holder with an unrelated process of a new start time", async () => {
		const { client, session } = await fake();
		client.addProcess(NAME, { pid: 5, pgid: 5, args: "node job" });
		const before = (await client.listCommands(session)).find(
			(p) => p.pid === 5,
		);

		client.reusePid(NAME, 5, { pgid: 5 });
		const after = (await client.listCommands(session)).find((p) => p.pid === 5);

		expect(after?.args).toBe("sleep 1");
		expect(after?.startedAt).not.toBe(before?.startedAt);
	});

	it("reusePid does nothing once the session is not running", async () => {
		const { client, session } = await fake();
		client.endSession(NAME);

		client.reusePid(NAME, 5);

		expect(client.liveProcesses(NAME)).toEqual([]);
		await expect(client.listCommands(session)).rejects.toThrow();
	});
});
