import { describe, expect, it } from "vitest";
import { createFakeKv } from "../feedback/kv.fake.js";
import { createFakeSandboxClient } from "./fake-client.js";
import { jobDirOf, jobsKey, liveJobs } from "./sbx-state.js";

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
