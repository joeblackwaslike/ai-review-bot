import { describe, expect, it, vi } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";
import {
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
