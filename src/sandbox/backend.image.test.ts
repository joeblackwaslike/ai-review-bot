import { describe, expect, it } from "vitest";
import { createHarness, runInput } from "./backend.fake.js";
import { SandboxBackend, sandboxNameOf } from "./backend.js";
import { sbxKey } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const OLD = "runner:old";
const NEW = "runner:new";

const recordOf = async (kv: { get(k: string): Promise<string | null> }) =>
	JSON.parse((await kv.get(sbxKey(NAME))) ?? "{}");

describe("runner image rotation", () => {
	it("creates a new sandbox from the configured image and records it", async () => {
		const { backend, client, kv } = createHarness({ image: OLD });

		await backend.acquireSlot(runInput("r1"));

		expect(client.imageOf(NAME)).toBe(OLD);
		expect((await recordOf(kv)).image).toBe(OLD);
		expect(client.removals()).toEqual([]);
	});

	it("keeps the sandbox when the image is unchanged", async () => {
		const { backend, client } = createHarness({ image: OLD });
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);

		await backend.acquireSlot(runInput("r2"));

		expect(client.removals()).toEqual([]);
		expect(client.sessionsCreated(NAME)).toBe(2);
	});

	it("rebuilds the sandbox from the new image once the old session has ended", async () => {
		const { backend, client, kv, deps, events } = createHarness({
			image: OLD,
		});
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);

		await new SandboxBackend({ ...deps, image: NEW }).acquireSlot(
			runInput("r2"),
		);

		expect(client.removals()).toEqual([NAME]);
		expect(client.imageOf(NAME)).toBe(NEW);
		expect((await recordOf(kv)).image).toBe(NEW);
		expect(events).toContainEqual({
			type: "sandbox_image_rotated",
			sandbox: NAME,
			from: OLD,
			to: NEW,
		});
	});

	it("rebuilds a sandbox whose record predates image tracking", async () => {
		const { backend, client, kv, deps } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);
		expect((await recordOf(kv)).image).toBeUndefined();

		await new SandboxBackend({ ...deps, image: NEW }).acquireSlot(
			runInput("r2"),
		);

		expect(client.removals()).toEqual([NAME]);
		expect(client.imageOf(NAME)).toBe(NEW);
	});

	it("leaves a live session alone when the image changed", async () => {
		const { backend, client, deps } = createHarness({ image: OLD });
		const first = await backend.acquireSlot(runInput("r1"));

		const second = await new SandboxBackend({
			...deps,
			image: NEW,
		}).acquireSlot(runInput("r2"));

		expect(second.sessionId).toBe(first.sessionId);
		expect(client.removals()).toEqual([]);
		expect(client.imageOf(NAME)).toBe(OLD);
	});

	it("never rotates when no image is configured", async () => {
		const { backend, client } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);

		await backend.acquireSlot(runInput("r2"));

		expect(client.removals()).toEqual([]);
	});
});
