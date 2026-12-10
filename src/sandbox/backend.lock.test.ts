import { afterEach, describe, expect, it, vi } from "vitest";
import { EXPIRE_IF_EQ } from "../feedback/kv-scripts.js";
import { createHarness } from "./backend.fake.js";
import { lockKey } from "./sbx-state.js";

afterEach(() => vi.useRealTimers());

const renewals = (spy: { mock: { calls: unknown[][] } }) =>
	spy.mock.calls.filter(([script]) => script === EXPIRE_IF_EQ);

describe("withSandboxLock", () => {
	it("renews the lock while the work outlives its TTL and stops afterwards", async () => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		const { backend, kv } = createHarness();
		const spy = vi.spyOn(kv, "eval");

		await backend.withSandboxLock("sbx", async (token) => {
			await vi.advanceTimersByTimeAsync(120_000);
			expect(await kv.get(lockKey("sbx"))).toBe(token);
			return "done";
		});

		expect(renewals(spy).length).toBeGreaterThanOrEqual(2);
		const after = renewals(spy).length;
		await vi.advanceTimersByTimeAsync(240_000);
		expect(renewals(spy).length).toBe(after);
	});
});
