import { describe, expect, it } from "vitest";
import { createHarness, runInput } from "./backend.fake.js";
import { SandboxBackend, SandboxBusyError, sandboxNameOf } from "./backend.js";
import type { NetworkPolicy } from "./client.js";
import { PolicyUpdateError } from "./policy.js";
import { lockKey, readSbx } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const MINUTE = 60_000;

function hosts(policy: NetworkPolicy | undefined): string[] {
	if (policy === undefined || typeof policy === "string") return [];
	return Array.isArray(policy.allow)
		? policy.allow
		: Object.keys(policy.allow ?? {});
}

describe("release never leaves an ended job's credentials active", () => {
	it("retries with deny-all when narrowing fails, still stamps and deletes", async () => {
		const { backend, client, kv, time } = createHarness();
		const a = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		time.now += MINUTE;
		client.failUpdate(new Error("down"), 1);

		await expect(backend.releaseSlot(a)).rejects.toBeInstanceOf(
			PolicyUpdateError,
		);

		expect(client.policyOf(NAME)).toBe("deny-all");
		expect(await kv.get("run-slot:r1")).toBeNull();
		expect((await readSbx(kv, NAME))?.lastJobEnd).toBe(time.now);
		expect(await kv.zrangebyscore(`jobs:${NAME}`, "-inf", "+inf")).toEqual([]);
	});

	it("stops the session when deny-all also fails", async () => {
		const { backend, client, kv } = createHarness();
		const a = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		client.failUpdate(new Error("down"));

		await expect(backend.releaseSlot(a)).rejects.toBeInstanceOf(
			PolicyUpdateError,
		);

		expect(client.stopCalls()).toContain(NAME);
		expect((await client.currentSession(NAME))?.status).toBe("ended");
		expect(await kv.get("run-slot:r1")).toBeNull();
	});

	it("falls back to deny-all when the job listing fails", async () => {
		const { backend, client, kv } = createHarness();
		const a = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const original = kv.zrangebyscore.bind(kv);
		let failing = true;
		kv.zrangebyscore = async (...args) => {
			if (failing) throw new Error("redis down");
			return original(...args);
		};
		const release = backend.releaseSlot(a);
		await expect(release).rejects.toThrow("redis down");
		failing = false;

		expect(client.policyOf(NAME)).toBe("deny-all");
		expect(await kv.get("run-slot:r1")).toBeNull();
	});

	it("removes an ended job's provider key although the token cannot be minted", async () => {
		const warm = createHarness();
		const a = await warm.backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await warm.backend.acquireSlot(runInput("r2", 7, ["openai"]));
		const cold = new SandboxBackend({
			...warm.deps,
			policy: {
				mintToken: async () => {
					throw new Error("401");
				},
				providerKeys: warm.deps.policy.providerKeys,
			},
		});

		await cold.releaseSlot(a);

		const policy = warm.client.policyOf(NAME);
		expect(hosts(policy)).toContain("api.openai.com");
		expect(hosts(policy)).not.toContain("api.anthropic.com");
		expect(JSON.stringify(policy)).not.toContain("sk-ant-secret");
		expect(JSON.stringify(policy)).toContain("sk-oai-secret");
	});
});

describe("failed admission", () => {
	it("re-syncs the policy to the surviving jobs", async () => {
		const { backend, client, kv } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const set = kv.set.bind(kv);
		kv.set = async (key, ...rest) => {
			if (key === "run-slot:r2") throw new Error("redis down");
			return set(key, ...rest);
		};

		await expect(
			backend.acquireSlot(runInput("r2", 7, ["openai"])),
		).rejects.toThrow("redis down");

		expect(hosts(client.policyOf(NAME))).toContain("api.anthropic.com");
		expect(hosts(client.policyOf(NAME))).not.toContain("api.openai.com");
	});
});

describe("resumed sandbox", () => {
	it("is denied all egress before any command runs", async () => {
		const { backend, client } = createHarness();
		await client.getOrCreate(NAME, {
			timeoutMs: 1,
			networkPolicy: "allow-all",
		});
		client.endSession(NAME);
		const seen: (NetworkPolicy | undefined)[] = [];
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			seen.push(client.policyOf(NAME));
			return run(ref, command);
		};

		await backend.acquireSlot(runInput("r1"));

		expect(seen.length).toBeGreaterThan(0);
		expect(seen[0]).toBe("deny-all");
	});

	it("leaves a shared running session's policy alone", async () => {
		const { backend, client } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const before = client.updateCount();

		await backend.acquireSlot(runInput("r2", 7, ["anthropic"]));

		expect(client.updateCount() - before).toBe(1);
	});
});

describe("lock lost", () => {
	it("aborts without updating when the lock expires during the mint", async () => {
		const { backend, client, kv } = createHarness({
			policy: {
				async mintToken() {
					await kv.del(lockKey(NAME));
					return "ghs_t";
				},
				providerKeys: () => ({ anthropic: "k" }),
			},
		});

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toBeInstanceOf(
			SandboxBusyError,
		);

		expect(client.updateCount()).toBe(0);
		expect(client.policyOf(NAME)).toBe("deny-all");
	});
});

describe("dropped jobs", () => {
	it("emits an event for a live run whose slot record is gone", async () => {
		const { backend, kv, events } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		await kv.del("run-slot:r1");

		await backend.acquireSlot(runInput("r2"));

		expect(events).toContainEqual({
			type: "sandbox_policy_job_dropped",
			runId: "r1",
			sandbox: NAME,
		});
	});
});
