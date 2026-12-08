import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createHarness, runInput } from "../../src/sandbox/backend.fake.js";
import { sweepRequest } from "../../src/sandbox/sweeper.js";
import handler from "./sandbox-reaper.js";

const created = vi.hoisted(() => ({ kv: vi.fn(), client: vi.fn() }));

vi.mock("../../src/feedback/kv.js", () => ({
	createUpstashKv: () => created.kv(),
}));
vi.mock("../../src/sandbox/client.js", () => ({
	createVercelSandboxClient: () => created.client(),
}));

const SNAPSHOT = { ...process.env };

beforeEach(() => {
	created.kv.mockReset();
	created.client.mockReset();
	vi.spyOn(console, "log").mockImplementation(() => {});
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	for (const key of Object.keys(process.env)) {
		if (!(key in SNAPSHOT)) delete process.env[key];
	}
	Object.assign(process.env, SNAPSHOT);
});

const deps = () => {
	const { kv, client, deps: base } = createHarness();
	return {
		kv,
		client,
		clock: base.clock,
		root: base.root,
		idleMs: 600_000,
		maxSessionAgeMs: 86_400_000,
	};
};

function call(method: string, authorization?: string) {
	const out: {
		status?: number;
		body?: unknown;
		headers: Record<string, string>;
	} = { headers: {} };
	const res = {
		setHeader: (name: string, value: string) => {
			out.headers[name] = value;
			return res;
		},
		status: (code: number) => {
			out.status = code;
			return res;
		},
		json: (body: unknown) => {
			out.body = body;
			return res;
		},
	} as unknown as VercelResponse;
	const req = { method, headers: { authorization } } as VercelRequest;
	return handler(req, res).then(() => out);
}

describe("sandbox reaper request", () => {
	it.each([
		undefined,
		"Bearer wrong",
		"cron",
		"Bearer cronX",
		"Bearer cron ",
		"Bearer ",
	])("rejects the authorization %j and builds no dependencies", async (authorization) => {
		const buildDeps = vi.fn(deps);

		const result = await sweepRequest({
			authorization,
			secret: "cron",
			buildDeps,
		});

		expect(result.status).toBe(401);
		expect(buildDeps).not.toHaveBeenCalled();
	});

	it("rejects every call when no secret is configured", async () => {
		const buildDeps = vi.fn(deps);

		const result = await sweepRequest({
			authorization: "Bearer ",
			secret: "",
			buildDeps,
		});

		expect(result.status).toBe(401);
		expect(buildDeps).not.toHaveBeenCalled();
	});

	it("runs a sweep for the right secret", async () => {
		const result = await sweepRequest({
			authorization: "Bearer cron",
			secret: "cron",
			buildDeps: deps,
		});

		expect(result).toEqual({
			status: 200,
			body: { stopped: [], failed: [] },
		});
	});

	it("answers 500 without a stack when the sweep itself fails", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});

		const result = await sweepRequest({
			authorization: "Bearer cron",
			secret: "cron",
			buildDeps: () => {
				throw new Error("kv down");
			},
		});

		expect(result).toEqual({ status: 500, body: { error: "sweep failed" } });
	});

	it("logs the cause of a pass-level failure while the body stays generic", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		const result = await sweepRequest({
			authorization: "Bearer cron",
			secret: "cron",
			buildDeps: () => {
				throw new TypeError("KV_REST_API_URL is missing\u001b[31m");
			},
		});

		expect(JSON.stringify(result.body)).not.toContain("KV_REST_API_URL");
		expect(logged).toHaveBeenCalledWith("sandbox reaper: sweep failed", {
			error: "TypeError",
			message: "KV_REST_API_URL is missing",
		});
	});
});

describe("sandbox reaper handler", () => {
	it("answers 401 and creates no KV client when CRON_SECRET is unset", async () => {
		delete process.env.CRON_SECRET;

		const out = await call("GET", "Bearer anything");

		expect(out.status).toBe(401);
		expect(created.kv).not.toHaveBeenCalled();
		expect(created.client).not.toHaveBeenCalled();
	});

	it("answers 405 with an Allow header for anything but GET", async () => {
		process.env.CRON_SECRET = "cron";

		for (const method of ["POST", "PUT", "DELETE"]) {
			const out = await call(method, "Bearer cron");
			expect(out.status).toBe(405);
			expect(out.headers.Allow).toBe("GET");
		}
		expect(created.kv).not.toHaveBeenCalled();
	});

	it("sweeps on an authorized GET: an idle sandbox is stopped", async () => {
		process.env.CRON_SECRET = "cron";
		const harness = createHarness();
		const slot = await harness.backend.acquireSlot(runInput("r1", 1));
		await harness.backend.releaseSlot(slot);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(harness.time.now + 30 * 60_000);
		created.kv.mockReturnValue(harness.kv);
		created.client.mockReturnValue(harness.client);

		const out = await call("GET", "Bearer cron");

		expect(out.status).toBe(200);
		expect(out.body).toEqual({ stopped: [slot.sandbox], failed: [] });
		expect(harness.client.stopCalls()).toEqual([slot.sandbox]);
	});

	it("answers 200 with nothing to do when no sandbox is indexed", async () => {
		process.env.CRON_SECRET = "cron";
		const built = deps();
		created.kv.mockReturnValue(built.kv);
		created.client.mockReturnValue(built.client);

		const out = await call("GET", "Bearer cron");

		expect(out.status).toBe(200);
		expect(out.body).toEqual({ stopped: [], failed: [] });
	});
});
