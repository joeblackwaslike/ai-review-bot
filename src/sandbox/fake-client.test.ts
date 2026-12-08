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
});
