import { describe, expect, it } from "vitest";
import { createHarness, runInput } from "./backend.fake.js";
import { SandboxBackend, SandboxBusyError, sandboxNameOf } from "./backend.js";
import { lockKey, sbxKey } from "./sbx-state.js";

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

	it("keeps the record's image when the session is live", async () => {
		const { backend, kv, deps } = createHarness({ image: OLD });
		await backend.acquireSlot(runInput("r1"));

		await new SandboxBackend({ ...deps, image: NEW }).acquireSlot(
			runInput("r2"),
		);

		expect((await recordOf(kv)).image).toBe(OLD);
	});

	it("does not delete a sandbox whose session still runs when the record lags", async () => {
		const { backend, client, kv, deps } = createHarness({ image: OLD });
		const first = await backend.acquireSlot(runInput("r1"));
		await kv.set(
			sbxKey(NAME),
			JSON.stringify({ ...(await recordOf(kv)), state: "stopped" }),
		);

		const second = await new SandboxBackend({
			...deps,
			image: NEW,
		}).acquireSlot(runInput("r2"));

		expect(second.sessionId).toBe(first.sessionId);
		expect(client.removals()).toEqual([]);
		expect(client.imageOf(NAME)).toBe(OLD);
		expect((await recordOf(kv)).image).toBe(OLD);
	});

	it("surfaces a failed removal, keeps the old record and rotates on the next try", async () => {
		const { backend, client, kv, deps } = createHarness({ image: OLD });
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);
		const remove = client.remove.bind(client);
		client.remove = async () => {
			throw new Error("boom");
		};
		const next = new SandboxBackend({ ...deps, image: NEW });

		await expect(next.acquireSlot(runInput("r2"))).rejects.toThrow("boom");

		expect(await recordOf(kv)).toMatchObject({ state: "stopped", image: OLD });
		expect(client.imageOf(NAME)).toBe(OLD);
		client.remove = remove;
		await next.acquireSlot(runInput("r2"));
		expect(client.imageOf(NAME)).toBe(NEW);
	});

	it("does not delete when the lock is lost before the removal", async () => {
		const { backend, client, kv, deps } = createHarness({ image: OLD });
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);
		const current = client.currentSession.bind(client);
		let calls = 0;
		client.currentSession = async (name) => {
			calls += 1;
			if (calls === 2) await kv.set(lockKey(NAME), "someone-else");
			return current(name);
		};

		await expect(
			new SandboxBackend({ ...deps, image: NEW }).acquireSlot(runInput("r2")),
		).rejects.toBeInstanceOf(SandboxBusyError);

		expect(client.removals()).toEqual([]);
		expect(client.imageOf(NAME)).toBe(OLD);
	});

	it("does not rebuild again after an admission fails once the sandbox was rebuilt", async () => {
		const { backend, client, deps } = createHarness({ image: OLD });
		await backend.acquireSlot(runInput("r1"));
		client.endSession(NAME);
		const mint = deps.policy.mintToken;
		deps.policy.mintToken = async () => {
			throw new Error("mint failed");
		};
		const next = new SandboxBackend({ ...deps, image: NEW });

		await expect(next.acquireSlot(runInput("r2"))).rejects.toThrow();
		deps.policy.mintToken = mint;
		client.endSession(NAME);
		await next.acquireSlot(runInput("r2"));

		expect(client.removals()).toEqual([NAME]);
		expect(client.imageOf(NAME)).toBe(NEW);
	});
});
