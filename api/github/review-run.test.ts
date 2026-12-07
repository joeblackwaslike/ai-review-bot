import type { VercelRequest, VercelResponse } from "@vercel/node";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	applyLiveOverrides,
	getEffectiveConfig,
} from "../../src/config/edge.js";
import { getConfigTree, resetConfigForTests } from "../../src/config/load.js";
import handler from "./review-run.js";

const readRawBody = vi.hoisted(() => vi.fn());
const verifyQStashSignature = vi.hoisted(() => vi.fn());
const runScheduledReview = vi.hoisted(() => vi.fn());
const getReviewerGitHubApp = vi.hoisted(() => vi.fn());

vi.mock("../../src/config/edge.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/config/edge.js")>()),
	getEffectiveConfig: vi.fn(),
}));
vi.mock("../../src/http.js", () => ({
	readRawBody: (...args: unknown[]) => readRawBody(...args),
}));
vi.mock("../../src/scheduler.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../../src/scheduler.js")>()),
	verifyQStashSignature: (...args: unknown[]) => verifyQStashSignature(...args),
}));
vi.mock("../../src/github-app.js", () => ({
	getReviewerGitHubApp: (...args: unknown[]) => getReviewerGitHubApp(...args),
	runScheduledReview: (...args: unknown[]) => runScheduledReview(...args),
}));

const KEY =
	"-----BEGIN PRIVATE KEY-----\nMIIEvgIBADANBgkqhkiG9w0BAQEFAASCBKgwggSkAgEAAoIBAQC7\n-----END PRIVATE KEY-----";
const SNAPSHOT = { ...process.env };
const BASE = {
	owner: "o",
	repo: "r",
	pullNumber: 7,
	headSha: "abc",
	action: "synchronize",
	installationId: 1,
};

function claudeEnv() {
	Object.assign(process.env, {
		GITHUB_APP_ID: "123",
		GITHUB_APP_PRIVATE_KEY: KEY,
		GITHUB_WEBHOOK_SECRET: "claude-secret",
		ANTHROPIC_API_KEY: "sk-ant",
	});
}

function stubRes() {
	const res = {
		statusCode: 0,
		body: undefined as unknown,
		status(code: number) {
			res.statusCode = code;
			return res;
		},
		json(payload: unknown) {
			res.body = payload;
			return res;
		},
		setHeader() {
			return res;
		},
	};
	return res;
}

async function call(body: unknown, signature: string | null = "sig") {
	readRawBody.mockResolvedValue(
		Buffer.from(typeof body === "string" ? body : JSON.stringify(body)),
	);
	const res = stubRes();
	await handler(
		{
			method: "POST",
			headers: signature ? { "upstash-signature": signature } : {},
		} as unknown as VercelRequest,
		res as unknown as VercelResponse,
	);
	return res;
}

let warn: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
	vi.clearAllMocks();
	verifyQStashSignature.mockResolvedValue(true);
	runScheduledReview.mockResolvedValue({ status: "reviewed" });
	getReviewerGitHubApp.mockReturnValue({ app: true });
	vi.mocked(getEffectiveConfig).mockImplementation(async () => ({
		config: getConfigTree(),
		applied: [],
		ignored: [],
	}));
	warn = vi.spyOn(console, "warn").mockImplementation(() => {});
	resetConfigForTests();
	claudeEnv();
	vi.mocked(getEffectiveConfig).mockImplementation(async () => ({
		config: getConfigTree(),
		applied: [],
		ignored: [],
	}));
});

afterEach(() => {
	warn.mockRestore();
	for (const key of Object.keys(process.env)) {
		if (!(key in SNAPSHOT)) delete process.env[key];
	}
	Object.assign(process.env, SNAPSHOT);
	resetConfigForTests();
});

describe("review-run request handling", () => {
	it("accepts an old-shape provider-only message and runs it as claude", async () => {
		const res = await call({ ...BASE, provider: "anthropic" });
		expect(res.statusCode).toBe(200);
		expect(getReviewerGitHubApp).toHaveBeenCalledWith("claude");
		expect(runScheduledReview).toHaveBeenCalledTimes(1);
	});

	it("keeps a well-formed runId", async () => {
		await call({ ...BASE, provider: "anthropic", runId: "01JKEEP_this-id" });
		expect(runScheduledReview.mock.calls[0]?.[0].runId).toBe("01JKEEP_this-id");
	});

	it("derives the same runId for every delivery of a legacy message", async () => {
		await call({ ...BASE, provider: "anthropic" });
		await call({ ...BASE, provider: "anthropic" });
		await call({ ...BASE, provider: "anthropic", headSha: "def" });
		const [first, second, other] = runScheduledReview.mock.calls.map(
			(c) => c[0].runId,
		);
		expect(first).toMatch(/^legacy-[0-9a-f]{20}$/);
		expect(second).toBe(first);
		expect(other).not.toBe(first);
	});

	it.each([
		["a number", 123],
		["an empty string", ""],
		["null", null],
		["an object", { a: 1 }],
		["a string with a space", "a b"],
		["a string with a colon", "a:b"],
		["a 65 character string", "a".repeat(65)],
	])("replaces %s instead of trusting it", async (_name, runId) => {
		const res = await call({ ...BASE, provider: "anthropic", runId });
		expect(res.statusCode).toBe(200);
		expect(runScheduledReview.mock.calls[0]?.[0].runId).toMatch(
			/^legacy-[0-9a-f]{20}$/,
		);
	});

	it("gives distinct runIds to messages whose lossy dedup ids would collide", async () => {
		const bodies = [
			{ ...BASE, provider: "anthropic", owner: "foo.bar" },
			{ ...BASE, provider: "anthropic", owner: "foo-bar" },
			{ ...BASE, provider: "anthropic", repo: "x.y" },
			{ ...BASE, provider: "anthropic", repo: "x-y" },
			{ ...BASE, provider: "anthropic", pullNumber: 8 },
			{ ...BASE, provider: "anthropic", headSha: "abd" },
			{ ...BASE, provider: "anthropic" },
		];
		for (const body of bodies) await call(body);
		const ids = runScheduledReview.mock.calls.map((c) => c[0].runId);
		expect(new Set(ids).size).toBe(bodies.length);
	});

	it("does not let a hostile body crash the handler or skip signature verification", async () => {
		const hostile = {
			...BASE,
			provider: "anthropic",
			owner: { toString: 1 },
			repo: [1, { toString: 1 }],
		};
		verifyQStashSignature.mockResolvedValue(false);
		const rejected = await call(hostile);
		expect(rejected.statusCode).toBe(401);
		expect(runScheduledReview).not.toHaveBeenCalled();

		verifyQStashSignature.mockResolvedValue(true);
		const accepted = await call(hostile);
		expect(accepted.statusCode).toBe(200);
		expect(runScheduledReview.mock.calls[0]?.[0].runId).toMatch(
			/^legacy-[0-9a-f]{20}$/,
		);
	});

	it("carries sender, authorAssociation and mode through to runScheduledReview", async () => {
		const extra = {
			sender: { login: "joe", type: "User", permission: "write" },
			authorAssociation: "MEMBER",
			mode: "diff-only",
		};
		await call({ ...BASE, provider: "anthropic", runId: "r1", ...extra });
		expect(runScheduledReview.mock.calls[0]?.[0]).toMatchObject(extra);
	});

	it("passes the request start to runScheduledReview", async () => {
		const before = Date.now();
		await call({ ...BASE, provider: "anthropic" });
		const startedAt = runScheduledReview.mock.calls[0]?.[3];
		expect(typeof startedAt).toBe("number");
		expect(startedAt).toBeGreaterThanOrEqual(before);
		expect(startedAt).toBeLessThanOrEqual(Date.now());
	});

	it("accepts a message carrying both fields", async () => {
		const res = await call({
			...BASE,
			reviewer: "claude",
			provider: "anthropic",
		});
		expect(res.statusCode).toBe(200);
	});

	it("rejects an unverified body with 401 before parsing it", async () => {
		verifyQStashSignature.mockResolvedValue(false);
		for (const body of ["{nope", "null", { ...BASE, reviewer: "nope" }]) {
			const res = await call(body);
			expect(res.statusCode).toBe(401);
			expect(res.body).toEqual({ error: "Invalid QStash signature" });
		}
		expect(getReviewerGitHubApp).not.toHaveBeenCalled();
		expect(runScheduledReview).not.toHaveBeenCalled();
	});

	it("verifies the exact raw body and signature it received", async () => {
		await call({ ...BASE, reviewer: "claude" });
		expect(verifyQStashSignature).toHaveBeenCalledWith(
			expect.any(Object),
			JSON.stringify({ ...BASE, reviewer: "claude" }),
			"sig",
		);
	});

	it("answers 503 when the signature cannot be checked", async () => {
		verifyQStashSignature.mockRejectedValueOnce(new Error("config down"));
		vi.spyOn(console, "error").mockImplementation(() => {});
		const res = await call({ ...BASE, reviewer: "claude" });
		expect(res.statusCode).toBe(503);
		expect(runScheduledReview).not.toHaveBeenCalled();
	});

	it("rejects invalid JSON with 400", async () => {
		expect((await call("{nope")).statusCode).toBe(400);
	});

	it("rejects a message with neither field, or an unmapped provider, with 400", async () => {
		for (const body of [BASE, { ...BASE, provider: "gemini" }, "null", "[]"]) {
			const res = await call(body);
			expect(res.statusCode).toBe(400);
			expect(res.body).toEqual({ error: "Invalid or missing reviewer" });
		}
		expect(runScheduledReview).not.toHaveBeenCalled();
	});

	it("returns 404 for an unconfigured reviewer id", async () => {
		const res = await call({ ...BASE, reviewer: "nope" });
		expect(res.statusCode).toBe(404);
		expect(getReviewerGitHubApp).not.toHaveBeenCalled();
	});

	it("returns 503 for a configured reviewer that is not ready", async () => {
		const res = await call({ ...BASE, reviewer: "gemini" });
		expect(res.statusCode).toBe(503);
		expect(res.body).toEqual({ error: "Reviewer unavailable" });
		expect(getReviewerGitHubApp).not.toHaveBeenCalled();
		expect(runScheduledReview).not.toHaveBeenCalled();
	});

	it("rejects a missing signature header before any reviewer lookup", async () => {
		const res = await call({ ...BASE, provider: "anthropic" }, null);
		expect(res.statusCode).toBe(400);
		expect(getReviewerGitHubApp).not.toHaveBeenCalled();
	});

	it("rejects a bad signature with 401 without touching the reviewer app", async () => {
		verifyQStashSignature.mockResolvedValue(false);
		const res = await call({ ...BASE, provider: "anthropic" });
		expect(res.statusCode).toBe(401);
		expect(getReviewerGitHubApp).not.toHaveBeenCalled();
		expect(runScheduledReview).not.toHaveBeenCalled();
	});

	it("returns 503 instead of throwing when the app lookup raises after verification", async () => {
		getReviewerGitHubApp.mockImplementation(() => {
			throw new Error("not ready");
		});
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const res = await call({ ...BASE, provider: "anthropic" });
		expect(res.statusCode).toBe(503);
		err.mockRestore();
	});
});

describe("review-run live config", () => {
	it("skips with 503 when Edge disables the reviewer", async () => {
		vi.mocked(getEffectiveConfig).mockImplementation(async () =>
			applyLiveOverrides(getConfigTree(), {
				AI_REVIEW_REVIEWERS__CLAUDE__ENABLED: false,
			}),
		);
		const res = await call({ ...BASE, provider: "anthropic" });
		expect(res.statusCode).toBe(503);
		expect(runScheduledReview).not.toHaveBeenCalled();
	});
});

describe("review-run readiness logging", () => {
	it("logs readiness once per cold start with env var names only", async () => {
		delete process.env.GITHUB_WEBHOOK_SECRET;
		process.env.AI_REVIEW_REVIEWERS__CODEX__ENABLED = "false";
		process.env.AI_REVIEW_REVIEWERS__GEMINI__ENABLED = "false";
		await call({ ...BASE, provider: "anthropic" });
		await call({ ...BASE, provider: "anthropic" });
		const lines = warn.mock.calls
			.map((c) => String(c[0]))
			.filter((l) => l.startsWith("reviewer "));
		expect(lines).toHaveLength(1);
		expect(lines[0]).toContain("GITHUB_WEBHOOK_SECRET");
		expect(lines[0]).not.toContain("sk-ant");
		expect(lines[0]).not.toContain("BEGIN PRIVATE KEY");
	});
});
