import { describe, expect, it, vi } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import {
	RESUME_CLEANUP,
	SandboxBackend,
	sandboxNameOf,
	UNTRUSTED_SEMAPHORE_KEY,
	UntrustedCapacityError,
	UntrustedDisabledError,
	untrustedNameOf,
} from "./backend.js";
import { jobDirOf, jobsKey, sbxKey } from "./sbx-state.js";

const PERSISTENT = sandboxNameOf(7);
const untrusted = (runId: string) => ({
	...runInput(runId),
	trust: "untrusted" as const,
});
const withUntrusted = (limit = 2) => createHarness({ untrusted: { limit } });
const permits = (h: ReturnType<typeof createHarness>) =>
	h.kv._dump().zsets.get(UNTRUSTED_SEMAPHORE_KEY)?.size ?? 0;

describe("acquireUntrustedSlot", () => {
	it("forks the repo's latest snapshot into a private sandbox with no network", async () => {
		const h = withUntrusted();
		await h.client.getOrCreate(PERSISTENT, { timeoutMs: 1 });
		h.client.putFile(PERSISTENT, "/cache/warm", "x");

		const slot = await h.backend.acquireUntrustedSlot(untrusted("r1"));

		expect(slot).toMatchObject({
			runId: "r1",
			repoId: 7,
			sandbox: untrustedNameOf("r1"),
			ephemeral: true,
		});
		expect(h.client.forks()).toEqual([
			{ source: PERSISTENT, name: untrustedNameOf("r1") },
		]);
		expect(h.client.policyOf(slot.sandbox)).toBe("deny-all");
		expect(h.client.getFile(slot.sandbox, "/cache/warm")).toBe("x");
		expect(permits(h)).toBe(1);
	});

	it("untrusted runs never reuse the persistent sandbox", async () => {
		const h = withUntrusted();
		const trusted = await h.backend.acquireSlot(runInput("t1"));
		const sbxBefore = await h.kv.get(sbxKey(PERSISTENT));
		const jobsBefore = await h.kv.zrangebyscore(
			jobsKey(PERSISTENT),
			"-inf",
			"+inf",
		);

		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		await h.backend.startJob(slot, jobInput("u1"));
		await h.backend.releaseSlot(slot);

		expect(slot.sandbox).not.toBe(PERSISTENT);
		expect(slot.sessionId).not.toBe(trusted.sessionId);
		expect(h.client.sessionsCreated(PERSISTENT)).toBe(1);
		expect(h.client.stopCalls()).not.toContain(PERSISTENT);
		expect(
			h.client.hasFile(PERSISTENT, `${jobDirOf(h.deps.root, "u1")}/input.json`),
		).toBe(false);
		expect(await h.kv.get(sbxKey(PERSISTENT))).toBe(sbxBefore);
		expect(
			await h.kv.zrangebyscore(jobsKey(PERSISTENT), "-inf", "+inf"),
		).toEqual(jobsBefore);
		expect(h.client.policyOf(PERSISTENT)).not.toBe("deny-all");
	});

	it("never takes the persistent path for an untrusted run, nor the untrusted path for a trusted one", async () => {
		const h = withUntrusted();

		await expect(h.backend.acquireSlot(untrusted("u1"))).rejects.toThrow(
			"untrusted",
		);
		await expect(
			h.backend.acquireUntrustedSlot(runInput("t1")),
		).rejects.toThrow("untrusted");
		expect(h.client.forks()).toEqual([]);
		expect(permits(h)).toBe(0);
	});

	it("untrusted slot is discarded on release", async () => {
		const h = withUntrusted();
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));

		await h.backend.releaseSlot(slot);

		expect(h.client.stopCalls()).toEqual([slot.sandbox]);
		expect((await h.client.currentSession(slot.sandbox))?.status).toBe("ended");
		expect(permits(h)).toBe(0);
		expect(await h.backend.recoverRun("u1")).toBeNull();
	});

	it("release is idempotent and gives the permit back once", async () => {
		const h = withUntrusted(1);
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));

		await h.backend.releaseSlot(slot);
		await h.backend.releaseSlot(slot);
		const next = await h.backend.acquireUntrustedSlot(untrusted("u2"));
		await h.backend.releaseSlot(slot);

		expect(next.runId).toBe("u2");
		expect(permits(h)).toBe(1);
	});

	it("refuses with a typed error when the semaphore is full, before creating anything", async () => {
		const h = withUntrusted(1);
		await h.backend.acquireUntrustedSlot(untrusted("u1"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u2")),
		).rejects.toBeInstanceOf(UntrustedCapacityError);
		expect(h.client.forks()).toHaveLength(1);
		expect(permits(h)).toBe(1);
	});

	it("frees a crashed holder's permit once it expires", async () => {
		const h = withUntrusted(1);
		await h.backend.acquireUntrustedSlot(untrusted("crashed"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u2")),
		).rejects.toBeInstanceOf(UntrustedCapacityError);
		h.time.now +=
			h.deps.sessionTimeoutMs + h.deps.jobBudgetSeconds * 1000 + 61_000;

		const slot = await h.backend.acquireUntrustedSlot(untrusted("u2"));
		expect(slot.runId).toBe("u2");
	});

	it("gives the permit back when the fork fails", async () => {
		const h = withUntrusted(1);
		vi.spyOn(h.client, "forkFrom").mockRejectedValueOnce(new Error("boom"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("boom");

		expect(permits(h)).toBe(0);
		expect(await h.backend.recoverRun("u1")).toBeNull();
		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u2")),
		).resolves.toMatchObject({ runId: "u2" });
	});

	it("discards the sandbox and gives the permit back when saving the run fails", async () => {
		const h = withUntrusted(1);
		vi.spyOn(h.kv, "set").mockRejectedValueOnce(new Error("kv down"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("kv down");

		expect(h.client.stopCalls()).toEqual([untrustedNameOf("u1")]);
		expect(permits(h)).toBe(0);
	});

	it("keeps the permit when the sandbox cannot be stopped, so the cap still counts it", async () => {
		const h = withUntrusted(1);
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		vi.spyOn(h.client, "stop").mockRejectedValueOnce(new Error("stop failed"));

		await expect(h.backend.releaseSlot(slot)).rejects.toThrow("stop failed");
		expect(permits(h)).toBe(1);

		await h.backend.releaseSlot(slot);
		expect(permits(h)).toBe(0);
	});

	it("re-enters with the same run id without a second sandbox or permit", async () => {
		const h = withUntrusted();

		const first = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		const second = await h.backend.acquireUntrustedSlot(untrusted("u1"));

		expect(second).toEqual(first);
		expect(h.client.forks()).toHaveLength(1);
		expect(permits(h)).toBe(1);
	});

	it("does not run a released run again", async () => {
		const h = withUntrusted();
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		await h.backend.releaseSlot(slot);

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("released");
		expect(permits(h)).toBe(0);
	});

	it("is off unless the backend is given an untrusted limit", async () => {
		const h = createHarness();

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toBeInstanceOf(UntrustedDisabledError);
		expect(h.client.forks()).toEqual([]);
		expect(permits(h)).toBe(0);
	});

	it("is not enabled by the production wiring", async () => {
		const { readFile } = await import("node:fs/promises");
		const wiring = await readFile(
			new URL("./wiring.ts", import.meta.url),
			"utf8",
		);

		expect(wiring).not.toMatch(/untrusted\s*:/);
		expect(SandboxBackend.prototype.acquireUntrustedSlot).toBeTypeOf(
			"function",
		);
	});

	it("starts no heartbeat or job-set entry under the throwaway sandbox's name", async () => {
		const h = withUntrusted();
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));

		const job = await h.backend.startJob(slot, jobInput("u1"));
		await h.backend.pollJob(job);
		await h.backend.releaseSlot(slot);

		expect(h.kv._dump().zsets.get(jobsKey(slot.sandbox))).toBeUndefined();
		expect(await h.kv.get(sbxKey(slot.sandbox))).toBeNull();
	});
});

describe("acquireUntrustedSlot failure handling", () => {
	it("stops a sandbox the fork created before it failed, by name, and frees the permit", async () => {
		const h = withUntrusted(1);
		const fork = h.client.forkFrom.bind(h.client);
		vi.spyOn(h.client, "forkFrom").mockImplementationOnce(async (...args) => {
			await fork(...args);
			throw new Error("never became ready");
		});

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("never became ready");

		expect(h.client.stopCalls()).toEqual([untrustedNameOf("u1")]);
		expect(permits(h)).toBe(0);
	});

	it("keeps the permit and reports the sandbox when it cannot be discarded", async () => {
		const h = withUntrusted(1);
		const fork = h.client.forkFrom.bind(h.client);
		vi.spyOn(h.client, "forkFrom").mockImplementationOnce(async (...args) => {
			await fork(...args);
			throw new Error("never became ready");
		});
		vi.spyOn(h.client, "stop").mockRejectedValue(new TypeError("stop failed"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("never became ready");

		expect(permits(h)).toBe(1);
		expect(h.events).toContainEqual({
			type: "untrusted_discard_failed",
			runId: "u1",
			sandbox: untrustedNameOf("u1"),
			errorName: "TypeError",
		});
	});

	it("stops a live sandbox left under the run's name before forking again", async () => {
		const h = withUntrusted();
		await h.client.getOrCreate(untrustedNameOf("u1"), { timeoutMs: 1 });

		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));

		expect(h.client.stopCalls()).toEqual([untrustedNameOf("u1")]);
		expect(slot.sandbox).toBe(untrustedNameOf("u1"));
		expect(await h.client.currentSession(slot.sandbox)).toMatchObject({
			status: "running",
			sessionId: slot.sessionId,
		});
	});

	it("keeps the permit and surfaces the error when the leftover sandbox cannot be stopped", async () => {
		const h = withUntrusted(1);
		await h.client.getOrCreate(untrustedNameOf("u1"), { timeoutMs: 1 });
		vi.spyOn(h.client, "stop").mockRejectedValue(new Error("stop failed"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("stop failed");

		expect(permits(h)).toBe(1);
		expect(h.client.forks()).toEqual([]);
	});

	it("frees a permit it already held once the discard shows no sandbox remains", async () => {
		const h = withUntrusted(2);
		await h.kv.zadd(UNTRUSTED_SEMAPHORE_KEY, h.time.now + 600_000, "u1");
		vi.spyOn(h.client, "forkFrom").mockRejectedValueOnce(new Error("boom"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("boom");

		expect(permits(h)).toBe(0);
	});

	it("keeps a permit it already held when the discard fails", async () => {
		const h = withUntrusted(2);
		await h.kv.zadd(UNTRUSTED_SEMAPHORE_KEY, h.time.now + 600_000, "u1");
		const fork = h.client.forkFrom.bind(h.client);
		vi.spyOn(h.client, "forkFrom").mockImplementationOnce(async (...args) => {
			await fork(...args);
			throw new Error("boom");
		});
		vi.spyOn(h.client, "stop").mockRejectedValue(new Error("stop failed"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toThrow("boom");

		expect(permits(h)).toBe(1);
	});

	it("still frees the permit and throws the original error when deleting the run record fails", async () => {
		const h = withUntrusted(1);
		vi.spyOn(h.client, "forkFrom").mockRejectedValueOnce(new Error("boom"));
		vi.spyOn(h.kv, "del").mockRejectedValueOnce(new TypeError("del down"));
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		const failure = await h.backend
			.acquireUntrustedSlot(untrusted("u1"))
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(Error);
		expect((failure as Error).message).toBe("boom");
		expect((failure as Error).cause).toBeInstanceOf(TypeError);
		expect(permits(h)).toBe(0);
		expect(logged).toHaveBeenCalled();
	});

	it("cleans the forked filesystem first, and discards the sandbox when cleanup fails", async () => {
		const ok = withUntrusted();
		const slot = await ok.backend.acquireUntrustedSlot(untrusted("u1"));
		const first = ok.client.commandLog()[0];
		expect(first?.cmd).toBe("bash");
		expect(first?.args?.[1]).toBe(RESUME_CLEANUP);
		expect(slot.ephemeral).toBe(true);

		const bad = withUntrusted(1);
		bad.client.failCommand("bash", 1, "rm failed");
		await expect(
			bad.backend.acquireUntrustedSlot(untrusted("u2")),
		).rejects.toThrow("rm failed");
		expect(bad.client.stopCalls()).toEqual([untrustedNameOf("u2")]);
		expect(permits(bad)).toBe(0);
		expect(await bad.backend.recoverRun("u2")).toBeNull();
	});
});

describe("untrusted permit lifetime", () => {
	const score = (h: ReturnType<typeof createHarness>) =>
		h.kv._dump().zsets.get(UNTRUSTED_SEMAPHORE_KEY)?.get("u1");

	it("is refreshed by the heartbeat", async () => {
		const h = withUntrusted();
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		const job = await h.backend.startJob(slot, jobInput("u1"));
		const before = score(h) ?? 0;

		h.time.now += 120_000;
		await h.backend.pollJob(job);

		expect(score(h)).toBe(before + 120_000);
	});

	it("is refreshed when the run re-enters", async () => {
		const h = withUntrusted();
		await h.backend.acquireUntrustedSlot(untrusted("u1"));
		const before = score(h) ?? 0;

		h.time.now += 120_000;
		await h.backend.acquireUntrustedSlot(untrusted("u1"));

		expect(score(h)).toBe(before + 120_000);
	});
});

describe("untrusted permit refresh results", () => {
	const lapse = async (h: ReturnType<typeof createHarness>) => {
		h.time.now +=
			h.deps.sessionTimeoutMs + h.deps.jobBudgetSeconds * 1000 + 61_000;
	};
	const lost = (h: ReturnType<typeof createHarness>) =>
		h.events.filter((event) => event.type === "untrusted_permit_lost");

	it("re-entry with a lapsed permit that someone else took discards the sandbox and refuses", async () => {
		const h = withUntrusted(1);
		await h.backend.acquireUntrustedSlot(untrusted("u1"));
		await lapse(h);
		await h.backend.acquireUntrustedSlot(untrusted("u2"));

		await expect(
			h.backend.acquireUntrustedSlot(untrusted("u1")),
		).rejects.toBeInstanceOf(UntrustedCapacityError);

		expect(h.client.stopCalls()).toEqual([untrustedNameOf("u1")]);
	});

	it("re-entry with a lapsed permit that is still free retakes it and reports the lapse", async () => {
		const h = withUntrusted(1);
		const first = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		await lapse(h);

		const again = await h.backend.acquireUntrustedSlot(untrusted("u1"));

		expect(again).toEqual(first);
		expect(permits(h)).toBe(1);
		expect(lost(h)).toEqual([
			{
				type: "untrusted_permit_lost",
				runId: "u1",
				sandbox: untrustedNameOf("u1"),
			},
		]);
	});

	it("heartbeat reports a lapsed permit and keeps polling, even when the cap is full", async () => {
		const h = withUntrusted(1);
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		const job = await h.backend.startJob(slot, jobInput("u1"));
		await lapse(h);
		await h.kv.zadd(UNTRUSTED_SEMAPHORE_KEY, h.time.now + 600_000, "u2");

		await expect(h.backend.pollJob(job)).resolves.toBeDefined();

		expect(lost(h)).toHaveLength(1);
	});

	it("does not leave a permit behind when the run is released between the check and the refresh", async () => {
		const h = withUntrusted();
		const slot = await h.backend.acquireUntrustedSlot(untrusted("u1"));
		const job = await h.backend.startJob(slot, jobInput("u1"));
		const evalOnce = h.kv.eval.bind(h.kv);
		vi.spyOn(h.kv, "eval").mockImplementationOnce(async (...args) => {
			await h.kv.zrem(UNTRUSTED_SEMAPHORE_KEY, "u1");
			await h.kv.set("run-released:u1", "1", 100);
			return evalOnce(...args);
		});

		await h.backend.pollJob(job);

		expect(permits(h)).toBe(0);
	});
});
