import { describe, expect, it } from "vitest";
import { createHarness, jobInput, runInput } from "./backend.fake.js";

describe("recoverRun", () => {
	it("returns null for a run that never started", async () => {
		const { backend } = createHarness();
		await expect(backend.recoverRun("r1")).resolves.toBeNull();
	});

	it("returns the slot and job a crashed invocation left behind", async () => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		const job = await backend.startJob(slot, jobInput("r1"));

		const recovered = await backend.recoverRun("r1");

		expect(recovered).toEqual({ slot, job });
		expect(recovered?.job).toMatchObject({
			runId: "r1",
			slot,
			pid: expect.any(Number),
			seen: expect.any(Array),
		});
	});

	it("returns only the slot when no job started", async () => {
		const { backend } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));

		const recovered = await backend.recoverRun("r1");

		expect(recovered).toEqual({ slot });
	});
});
