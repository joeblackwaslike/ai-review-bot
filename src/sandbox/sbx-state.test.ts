import { describe, expect, it, vi } from "vitest";
import { createFakeKv } from "../feedback/kv.fake.js";
import { createFakeSandboxClient } from "./fake-client.js";
import {
	assertSandboxRoot,
	jobDirOf,
	jobsKey,
	liveJobs,
	sandboxRoot,
	stopCurrentSession,
} from "./sbx-state.js";

const ROOT = "/vercel/sandbox/rb";
const NAME = "rb-1";
const NOW = Date.UTC(2026, 11, 5, 12);
const seconds = (ms: number) => Math.floor(ms / 1000);

async function setup() {
	const kv = createFakeKv();
	const client = createFakeSandboxClient();
	const session = await client.getOrCreate(NAME, { timeoutMs: 1 });
	const record = {
		state: "running" as const,
		updatedAt: NOW,
		sessionId: session.sessionId,
	};
	return { kv, client, record };
}

describe("liveJobs", () => {
	it("drops a stale entry with no process", async () => {
		const { kv, client, record } = await setup();
		await kv.zadd(jobsKey(NAME), seconds(NOW - 10 * 60_000), "r1");

		const live = await liveJobs(
			{ kv, client, clock: () => NOW, root: ROOT },
			NAME,
			record,
		);

		expect(live).toEqual([]);
		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([]);
	});

	it("keeps a stale entry whose process is listed", async () => {
		const { kv, client, record } = await setup();
		await kv.zadd(jobsKey(NAME), seconds(NOW - 10 * 60_000), "r1");
		client.addProcess(NAME, {
			pid: 50,
			pgid: 50,
			args: `node job.mjs ${jobDirOf(ROOT, "r1")}`,
		});

		const live = await liveJobs(
			{ kv, client, clock: () => NOW, root: ROOT },
			NAME,
			record,
		);

		expect(live).toEqual(["r1"]);
	});

	it("counts a heartbeat refreshed while the listing was in flight and does not delete it", async () => {
		const { kv, client, record } = await setup();
		await kv.zadd(jobsKey(NAME), seconds(NOW - 10 * 60_000), "r1");
		const refreshing = {
			...client,
			listCommands: async (ref: { sandbox: string; sessionId: string }) => {
				await kv.zadd(jobsKey(NAME), seconds(NOW), "r1");
				return client.listCommands(ref);
			},
		};

		const live = await liveJobs(
			{ kv, client: refreshing, clock: () => NOW, root: ROOT },
			NAME,
			record,
		);

		expect(live).toEqual(["r1"]);
		expect(await kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf")).toEqual([
			"r1",
		]);
	});
});

describe("liveJobs when it cannot inspect the current session", () => {
	const stale = seconds(NOW - 10 * 60_000);
	const live = (
		harness: Awaited<ReturnType<typeof setup>>,
		record: Parameters<typeof liveJobs>[2],
	) =>
		liveJobs(
			{ kv: harness.kv, client: harness.client, clock: () => NOW, root: ROOT },
			NAME,
			record,
		);
	const members = (harness: Awaited<ReturnType<typeof setup>>) =>
		harness.kv.zrangebyscore(jobsKey(NAME), "-inf", "+inf");

	it("reads the CURRENT session, not the one the record names", async () => {
		const harness = await setup();
		await harness.kv.zadd(jobsKey(NAME), stale, "r1");
		harness.client.addProcess(NAME, {
			pid: 50,
			pgid: 50,
			args: `node job.mjs ${jobDirOf(ROOT, "r1")}`,
		});

		const result = await live(harness, {
			...harness.record,
			sessionId: "an-ended-session",
		});

		expect(result).toEqual(["r1"]);
		expect(await members(harness)).toEqual(["r1"]);
	});

	it("treats every entry as unknown and prunes nothing when the current session ended", async () => {
		const harness = await setup();
		await harness.kv.zadd(jobsKey(NAME), stale, "r1");
		harness.client.endSession(NAME);

		expect(await live(harness, harness.record)).toEqual(["r1"]);
		expect(await members(harness)).toEqual(["r1"]);
	});

	it("does the same when there is no record, or the record has no session", async () => {
		const harness = await setup();
		await harness.kv.zadd(jobsKey(NAME), stale, "r1");

		expect(await live(harness, null)).toEqual(["r1"]);
		expect(await live(harness, { state: "stopped", updatedAt: NOW })).toEqual([
			"r1",
		]);
		expect(await members(harness)).toEqual(["r1"]);
	});

	it("does the same when the sandbox does not exist", async () => {
		const harness = await setup();
		await harness.kv.zadd(jobsKey("rb-9"), stale, "r1");

		const result = await liveJobs(
			{
				kv: harness.kv,
				client: harness.client,
				clock: () => NOW,
				root: ROOT,
			},
			"rb-9",
			{ ...harness.record, sessionId: "x" },
		);

		expect(result).toEqual(["r1"]);
		expect(
			await harness.kv.zrangebyscore(jobsKey("rb-9"), "-inf", "+inf"),
		).toEqual(["r1"]);
	});

	it("rejects when the listing fails and leaves the stale entry alone", async () => {
		const harness = await setup();
		await harness.kv.zadd(jobsKey(NAME), stale, "r1");
		harness.client.failListCommands(new Error("ps failed"));

		await expect(live(harness, harness.record)).rejects.toThrow("ps failed");
		expect(await members(harness)).toEqual(["r1"]);
	});

	it("rejects when ps itself fails through failCommand", async () => {
		const harness = await setup();
		await harness.kv.zadd(jobsKey(NAME), stale, "r1");
		harness.client.failCommand("ps", 1, "boom");

		await expect(live(harness, harness.record)).rejects.toThrow();
		expect(await members(harness)).toEqual(["r1"]);
	});
});

describe("the sandbox root", () => {
	it.each([
		"/vercel/sandbox/my root",
		"/a\tb",
		"/a\nb",
		"relative/root",
		"",
	])("rejects %j", (root) => {
		expect(() => assertSandboxRoot(root)).toThrow("sandbox root");
		expect(() => jobDirOf(root, "r1")).toThrow("sandbox root");
	});

	it("is rejected at startup when SANDBOX_ROOT has whitespace", () => {
		vi.stubEnv("SANDBOX_ROOT", "/data/my root");
		expect(() => sandboxRoot()).toThrow("sandbox root");
		vi.unstubAllEnvs();
	});
});

describe("stopCurrentSession with a pending session", () => {
	it("waits for it to run, then stops it, and never stops it while pending", async () => {
		const { client } = await setup();
		client.holdPending(NAME, 2);
		const sleeps: number[] = [];

		await stopCurrentSession(client, NAME, {
			sleep: async (ms) => {
				sleeps.push(ms);
			},
		});

		expect(sleeps.length).toBe(2);
		expect(client.stopCalls()).toEqual([NAME]);
	});

	it("gives up with a retryable error when the session never runs", async () => {
		const { client } = await setup();
		client.holdPending(NAME, 1000);

		await expect(
			stopCurrentSession(client, NAME, { sleep: async () => {}, waitMs: 2000 }),
		).rejects.toThrow("not ready");
		expect(client.stopCalls()).toEqual([]);
	});
});
