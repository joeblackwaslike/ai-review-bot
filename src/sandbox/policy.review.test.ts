import { describe, expect, it } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import { SandboxBackend, SandboxBusyError, sandboxNameOf } from "./backend.js";
import type { NetworkPolicy } from "./client.js";
import { PolicyManager, PolicyUpdateError } from "./policy.js";
import { lockKey, readSbx, sbxKey } from "./sbx-state.js";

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

describe("second review round", () => {
	it("denies a shared running session behind a stale record before cleanup", async () => {
		const { backend, client, kv, time } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await kv.zrem(`jobs:${NAME}`, "r1");
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ state: "stopped", updatedAt: time.now }),
			3600,
		);
		expect(hosts(client.policyOf(NAME))).toContain("api.anthropic.com");
		const seen: (NetworkPolicy | undefined)[] = [];
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			seen.push(client.policyOf(NAME));
			return run(ref, command);
		};

		await backend.acquireSlot(runInput("r2", 7, ["openai"]));

		expect(seen[0]).toBe("deny-all");
	});

	it("rolls an existing session back to no access when the record was stale", async () => {
		const { backend, client, kv, time } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await kv.zrem(`jobs:${NAME}`, "r1");
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ state: "stopped", updatedAt: time.now }),
			3600,
		);
		const set = kv.set.bind(kv);
		kv.set = async (key, ...rest) => {
			if (key === "run-slot:r2") throw new Error("redis down");
			return set(key, ...rest);
		};

		await expect(
			backend.acquireSlot(runInput("r2", 7, ["openai"])),
		).rejects.toThrow("redis down");

		expect(client.policyOf(NAME)).toBe("deny-all");
	});

	it("rollback falls back to deny-all and then to stopping the session", async () => {
		const { backend, client, kv } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const set = kv.set.bind(kv);
		kv.set = async (key, ...rest) => {
			if (key === "run-slot:r2") {
				client.failUpdate(new Error("down"));
				throw new Error("redis down");
			}
			return set(key, ...rest);
		};

		await expect(
			backend.acquireSlot(runInput("r2", 7, ["openai"])),
		).rejects.toThrow("redis down");

		expect(client.stopCalls()).toContain(NAME);
	});

	it("narrowing never mints and drops the GitHub hosts on a cold instance", async () => {
		const warm = createHarness();
		const a = await warm.backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await warm.backend.acquireSlot(runInput("r2", 7, ["openai"]));
		let mints = 0;
		const cold = new SandboxBackend({
			...warm.deps,
			policy: {
				mintToken: async () => {
					mints += 1;
					return "ghs_new";
				},
				providerKeys: warm.deps.policy.providerKeys,
			},
		});

		await cold.releaseSlot(a);

		expect(mints).toBe(0);
		expect(hosts(warm.client.policyOf(NAME))).not.toContain("github.com");
		expect(hosts(warm.client.policyOf(NAME))).toContain("api.openai.com");
	});

	it("narrowing with a cached token keeps it and the old mint time", async () => {
		const { backend, client, kv, mints, time } = createHarness();
		const a = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await backend.acquireSlot(runInput("r2", 7, ["openai"]));
		const mintedAt = (await readSbx(kv, NAME))?.tokenMintedAt;
		time.now += 10 * MINUTE;
		await kv.zadd(`jobs:${NAME}`, Math.floor(time.now / 1000), "r2");

		await backend.releaseSlot(a);

		expect(mints).toHaveLength(1);
		expect(hosts(client.policyOf(NAME))).toContain("github.com");
		expect((await readSbx(kv, NAME))?.tokenMintedAt).toBe(mintedAt);
	});

	it("still emits job_end and raises the policy error when the lock is lost mid-narrow", async () => {
		const { backend, kv, events, deps } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const losing = new SandboxBackend({
			...deps,
			policy: {
				mintToken: deps.policy.mintToken,
				providerKeys: () => {
					void kv.del(lockKey(NAME));
					return deps.policy.providerKeys();
				},
			},
		});
		await backend.acquireSlot(runInput("r2", 7, ["anthropic"]));

		await expect(losing.releaseSlot(slot)).rejects.toBeInstanceOf(
			SandboxBusyError,
		);

		expect(events).toContainEqual({
			type: "job_end",
			runId: "r1",
			sandbox: NAME,
		});
		expect(await kv.get("run-slot:r1")).toBeNull();
	});

	it("cancel with processes falls back to deny-all when narrowing fails", async () => {
		const { backend, client, kv } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const job = await backend.startJob(slot, jobInput("r1"));
		client.failUpdate(new Error("down"), 1);

		await expect(backend.cancelJob(job)).rejects.toBeInstanceOf(
			PolicyUpdateError,
		);

		expect(client.policyOf(NAME)).toBe("deny-all");
		expect((await readSbx(kv, NAME))?.state).toBe("draining");
	});

	it("does not stop the session when the lock is gone at fail-closed time", async () => {
		const { backend, client, kv } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const update = client.update.bind(client);
		client.update = async (ref, change) => {
			await kv.del(lockKey(NAME));
			return update(ref, change);
		};
		client.failUpdate(new Error("down"));

		await expect(backend.releaseSlot(slot)).rejects.toThrow();

		expect(client.stopCalls()).not.toContain(NAME);
	});

	it("stops a shared session whose deny-all failed, and reports busy", async () => {
		const { backend, client, kv, time } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await kv.zrem(`jobs:${NAME}`, "r1");
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ state: "stopped", updatedAt: time.now }),
			3600,
		);
		client.failUpdate(new Error("down"));

		await expect(
			backend.acquireSlot(runInput("r2", 7, ["openai"])),
		).rejects.toBeInstanceOf(SandboxBusyError);

		expect(client.stopCalls()).toContain(NAME);
	});

	it("finishes the release when the lock expires after a successful narrowing", async () => {
		const { backend, client, kv, events } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const update = client.update.bind(client);
		client.update = async (ref, change) => {
			await update(ref, change);
			await kv.del(lockKey(NAME));
		};

		await backend.releaseSlot(slot);

		expect(client.policyOf(NAME)).toBe("deny-all");
		expect(await kv.get("run-slot:r1")).toBeNull();
		expect(events).toContainEqual({
			type: "job_end",
			runId: "r1",
			sandbox: NAME,
		});
	});

	it("treats a fresh heartbeat on a shared session as a live job", async () => {
		const { backend, client, kv, time } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ state: "stopped", updatedAt: time.now }),
			3600,
		);
		const commands: string[] = [];
		const run = client.run.bind(client);
		client.run = async (ref, command) => {
			commands.push(command.args?.[1] ?? command.cmd);
			return run(ref, command);
		};
		const applied: unknown[] = [];
		const update = client.update.bind(client);
		client.update = async (ref, change) => {
			applied.push(change.networkPolicy);
			return update(ref, change);
		};

		await backend.acquireSlot(runInput("r2", 7, ["anthropic"]));

		expect(commands.some((c) => c.includes("worktree prune"))).toBe(false);
		expect(applied).not.toContain("deny-all");
	});

	it("leaves the sandbox alone when the lock is gone before fail-closed", async () => {
		const { deps, client } = createHarness();
		const manager = new PolicyManager(deps.policy, client, deps.clock);
		await client.getOrCreate(NAME, { timeoutMs: 1 });
		const ref = { sandbox: NAME, sessionId: `${NAME}-s1` };

		await manager.failClosed(ref, async () => false);

		expect(client.updateCount()).toBe(0);
		expect(client.stopCalls()).toEqual([]);
	});

	it("proceeds to deny-all and stop when the lock check itself fails", async () => {
		const { deps, client } = createHarness();
		const manager = new PolicyManager(deps.policy, client, deps.clock);
		await client.getOrCreate(NAME, { timeoutMs: 1 });
		const ref = { sandbox: NAME, sessionId: `${NAME}-s1` };
		client.failUpdate(new Error("down"));

		await manager.failClosed(ref, async () => {
			throw new Error("redis down");
		});

		expect(client.updateCount()).toBe(1);
		expect(client.stopCalls()).toContain(NAME);
	});

	it("finishes the release bookkeeping when the lock check itself fails", async () => {
		const { backend, kv, events, client } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const get = kv.get.bind(kv);
		kv.get = async (key) => {
			if (key === lockKey(NAME)) throw new Error("redis down");
			return get(key);
		};

		await expect(backend.releaseSlot(slot)).rejects.toThrow("redis down");

		expect(client.policyOf(NAME)).toBe("deny-all");
		expect(await get("run-slot:r1")).toBeNull();
		expect(events).toContainEqual({
			type: "job_end",
			runId: "r1",
			sandbox: NAME,
		});
	});
});
