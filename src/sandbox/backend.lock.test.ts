import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPIRE_IF_EQ } from "../feedback/kv-scripts.js";
import { createHarness } from "./backend.fake.js";
import { keepLockAlive, lockKey, tryLock } from "./sbx-state.js";

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const renewals = (spy: { mock: { calls: unknown[][] } }) =>
	spy.mock.calls.filter(([script]) => script === EXPIRE_IF_EQ);

describe("withSandboxLock", () => {
	it("keeps the lock past its TTL while work runs and stops renewing afterwards", async () => {
		vi.useFakeTimers();
		const { backend, kv } = createHarness();
		const spy = vi.spyOn(kv, "eval");

		await backend.withSandboxLock("sbx", async (token) => {
			await vi.advanceTimersByTimeAsync(300_000);
			expect(await kv.get(lockKey("sbx"))).toBe(token);
			return "done";
		});

		expect(await kv.get(lockKey("sbx"))).toBeNull();
		const after = renewals(spy).length;
		await vi.advanceTimersByTimeAsync(240_000);
		expect(renewals(spy).length).toBe(after);
	});

	it("stops renewing when the work throws", async () => {
		vi.useFakeTimers();
		const { backend, kv } = createHarness();
		const spy = vi.spyOn(kv, "eval");

		await expect(
			backend.withSandboxLock("sbx", async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		await vi.advanceTimersByTimeAsync(240_000);
		expect(renewals(spy)).toHaveLength(0);
	});
});

describe("keepLockAlive", () => {
	it("warns once and stops renewing after the lock is taken over", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { kv } = createHarness();
		await tryLock(kv, "sbx", "other");
		const spy = vi.spyOn(kv, "eval");

		const stop = keepLockAlive(kv, "sbx", "mine");
		await vi.advanceTimersByTimeAsync(240_000);
		stop();

		expect(renewals(spy)).toHaveLength(1);
		expect(warn).toHaveBeenCalledTimes(1);
	});

	it("logs a failed renewal and keeps trying", async () => {
		vi.useFakeTimers();
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const { kv } = createHarness();
		vi.spyOn(kv, "eval").mockRejectedValue(new Error("kv down"));

		const stop = keepLockAlive(kv, "sbx", "mine");
		await vi.advanceTimersByTimeAsync(120_000);
		stop();

		expect(warn).toHaveBeenCalledTimes(3);
	});
});
