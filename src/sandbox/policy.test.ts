import { describe, expect, it } from "vitest";
import type { TokenMinter } from "../materialize/watch-credentials.js";
import { createHarness, runInput } from "./backend.fake.js";
import { sandboxNameOf } from "./backend.js";
import type { NetworkPolicy } from "./client.js";
import {
	buildPolicy,
	githubTokenMinter,
	PolicyUpdateError,
	refreshPolicy,
	TokenMintError,
} from "./policy.js";
import { readSbx } from "./sbx-state.js";

const NAME = sandboxNameOf(7);
const MINUTE = 60_000;
const KEYS = { anthropic: "sk-ant-secret", openai: "sk-oai-secret" };
const ANTHROPIC = "api.anthropic.com";
const OPENAI = "api.openai.com";

function allowed(policy: NetworkPolicy | undefined): string[] {
	if (policy === undefined || typeof policy === "string") return [];
	const allow = policy.allow;
	if (Array.isArray(allow)) return allow;
	return Object.keys(allow ?? {});
}

function headersFor(policy: NetworkPolicy | undefined, host: string) {
	if (policy === undefined || typeof policy === "string") return [];
	const allow = policy.allow;
	if (allow === undefined || Array.isArray(allow)) return [];
	return (allow[host] ?? []).flatMap((rule) =>
		(rule.transform ?? []).map((t) => t.headers ?? {}),
	);
}

const job = (runId: string, ...providers: ("anthropic" | "openai")[]) => ({
	runId,
	repoName: "r",
	providers,
});

describe("buildPolicy", () => {
	it("policy is the union of live jobs' providers", () => {
		const policy = buildPolicy(
			[job("a", "anthropic"), job("b", "openai"), job("c", "anthropic")],
			{ github: "ghs_x" },
			KEYS,
		);

		expect(allowed(policy)).toEqual(
			expect.arrayContaining([
				ANTHROPIC,
				OPENAI,
				"github.com",
				"api.github.com",
			]),
		);
		expect(headersFor(policy, ANTHROPIC)).toEqual([
			{ "x-api-key": "sk-ant-secret" },
		]);
		expect(headersFor(policy, OPENAI)).toEqual([
			{ authorization: "Bearer sk-oai-secret" },
		]);
	});

	it("injects the GitHub token as Basic auth for git and Bearer for the API", () => {
		const policy = buildPolicy([job("a")], { github: "ghs_x" }, KEYS);

		const basic = Buffer.from("x-access-token:ghs_x").toString("base64");
		expect(headersFor(policy, "github.com")).toEqual([
			{ authorization: `Basic ${basic}` },
		]);
		expect(headersFor(policy, "api.github.com")).toEqual([
			{ authorization: "Bearer ghs_x" },
		]);
	});

	it("allows only the listed hosts and never the Serena usage ping", () => {
		const policy = buildPolicy([job("a", "anthropic")], { github: "t" }, KEYS);

		expect(allowed(policy).sort()).toEqual(
			[
				ANTHROPIC,
				"api.github.com",
				"files.pythonhosted.org",
				"github.com",
				"pypi.org",
				"registry.npmjs.org",
			].sort(),
		);
	});

	it("answers writes to the package registries with 403", () => {
		const policy = buildPolicy([job("a")], { github: "t" }, KEYS);

		const rules =
			typeof policy === "object" && !Array.isArray(policy.allow)
				? (policy.allow?.["registry.npmjs.org"] ?? [])
				: [];
		expect(rules[0]?.response?.statusCode).toBe(403);
		expect(rules[0]?.match?.method).toEqual(
			expect.arrayContaining(["PUT", "POST", "DELETE"]),
		);
		expect(rules[0]?.match?.method).not.toContain("GET");
	});

	it("denies everything when no job is live", () => {
		expect(buildPolicy([], { github: "t" }, KEYS)).toBe("deny-all");
	});

	it("throws when a needed provider has no key, never an open policy", () => {
		expect(() =>
			buildPolicy([job("a", "openai")], { github: "t" }, { anthropic: "k" }),
		).toThrow(/openai/);
	});

	it("never puts a credential in an error message", () => {
		try {
			buildPolicy(
				[job("a", "openai")],
				{ github: "ghs_leak" },
				{ anthropic: "sk-leak" },
			);
		} catch (error) {
			expect(String(error)).not.toMatch(/ghs_leak|sk-leak/);
		}
	});
});

describe("policy through the backend", () => {
	it("applies a deny-all policy at creation and the union at admission", async () => {
		const { backend, client } = createHarness();

		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));

		expect(allowed(client.policyOf(NAME))).toContain(ANTHROPIC);
		expect(allowed(client.policyOf(NAME))).not.toContain(OPENAI);
	});

	it("refresh during two concurrent jobs keeps both providers", async () => {
		const { backend, client } = createHarness();
		await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await backend.acquireSlot(runInput("r2", 7, ["openai"]));

		await refreshPolicy(backend, NAME);

		expect(allowed(client.policyOf(NAME))).toEqual(
			expect.arrayContaining([ANTHROPIC, OPENAI]),
		);
	});

	it("provider key removed when its last job ends", async () => {
		const { backend, client } = createHarness();
		const a = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		const b = await backend.acquireSlot(runInput("r2", 7, ["openai"]));

		await backend.releaseSlot(a);
		expect(allowed(client.policyOf(NAME))).not.toContain(ANTHROPIC);
		expect(allowed(client.policyOf(NAME))).toContain(OPENAI);

		await backend.releaseSlot(b);
		expect(client.policyOf(NAME)).toBe("deny-all");
	});

	it("a provider stays while another job still needs it", async () => {
		const { backend, client } = createHarness();
		const a = await backend.acquireSlot(runInput("r1", 7, ["anthropic"]));
		await backend.acquireSlot(runInput("r2", 7, ["anthropic"]));

		await backend.releaseSlot(a);

		expect(allowed(client.policyOf(NAME))).toContain(ANTHROPIC);
	});

	it("token older than 45 minutes is re-minted", async () => {
		const { backend, mints, time } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		time.now += 20 * MINUTE;
		await backend.acquireSlot(runInput("r2"));
		expect(mints).toHaveLength(1);

		time.now += 26 * MINUTE;
		await backend.acquireSlot(runInput("r3"));

		expect(mints).toHaveLength(2);
	});

	it("records tokenMintedAt in the sandbox record", async () => {
		const { backend, kv, time } = createHarness();

		await backend.acquireSlot(runInput("r1"));

		expect((await readSbx(kv, NAME))?.tokenMintedAt).toBe(time.now);
	});

	it("refreshPolicy re-mints an old token under the lock", async () => {
		const { backend, mints, client, kv, time } = createHarness();
		await backend.acquireSlot(runInput("r1"));
		time.now += 50 * MINUTE;
		await kv.zadd(`jobs:${NAME}`, Math.floor(time.now / 1000), "r1");

		await refreshPolicy(backend, NAME);

		expect(mints).toHaveLength(2);
		expect(headersFor(client.policyOf(NAME), "api.github.com")).toEqual([
			{ authorization: "Bearer ghs_minted_2" },
		]);
	});

	it("no write-scoped token is ever requested", async () => {
		const requests: Record<string, unknown>[] = [];
		const app: TokenMinter = {
			octokit: {
				async request(_route, params) {
					requests.push(params);
					return {
						data: {
							token: "ghs_real",
							expires_at: new Date(Date.now() + 3_600_000).toISOString(),
						},
					};
				},
			},
		};
		const { backend, kv, time } = createHarness({
			policy: {
				mintToken: githubTokenMinter(app, 99),
				providerKeys: () => KEYS,
			},
		});
		await backend.acquireSlot(runInput("r1"));
		time.now += 50 * MINUTE;
		await kv.zadd(`jobs:${NAME}`, Math.floor(time.now / 1000), "r1");
		await refreshPolicy(backend, NAME);

		expect(requests).toHaveLength(2);
		for (const params of requests) {
			expect(params.permissions).toEqual({
				contents: "read",
				metadata: "read",
			});
			expect(params.repositories).toEqual(["r"]);
		}
	});

	it("fails closed when the SDK update throws: admission fails and no job record remains", async () => {
		const { backend, client, kv } = createHarness();
		client.failUpdate(new Error("boom with sk-ant-secret"));

		const failure = await backend
			.acquireSlot(runInput("r1"))
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(PolicyUpdateError);
		expect(String(failure)).not.toContain("sk-ant-secret");
		expect(await kv.zrangebyscore(`jobs:${NAME}`, "-inf", "+inf")).toEqual([]);
		expect(await kv.get("run-slot:r1")).toBeNull();
	});

	it("fails closed when minting fails: no policy is applied and no job starts", async () => {
		const { backend, client } = createHarness({
			policy: {
				mintToken: async () => {
					throw new Error("401 Bad credentials ghs_leak");
				},
				providerKeys: () => KEYS,
			},
		});

		const failure = await backend
			.acquireSlot(runInput("r1"))
			.catch((error: unknown) => error);

		expect(failure).toBeInstanceOf(TokenMintError);
		expect(String(failure)).not.toContain("ghs_leak");
		expect(client.policyOf(NAME)).toBe("deny-all");
	});

	it("fails closed when a needed provider key is missing", async () => {
		const { backend, client } = createHarness({
			policy: {
				mintToken: async () => "ghs_t",
				providerKeys: () => ({}),
			},
		});

		await expect(backend.acquireSlot(runInput("r1"))).rejects.toThrow(
			/anthropic/,
		);
		expect(client.policyOf(NAME)).toBe("deny-all");
	});

	it("a failed update at release surfaces and the slot is kept for a retry", async () => {
		const { backend, client, kv } = createHarness();
		const slot = await backend.acquireSlot(runInput("r1"));
		client.failUpdate(new Error("down"));

		await expect(backend.releaseSlot(slot)).rejects.toBeInstanceOf(
			PolicyUpdateError,
		);
		expect(await kv.get("run-slot:r1")).not.toBeNull();

		client.failUpdate(null);
		await backend.releaseSlot(slot);
		expect(client.policyOf(NAME)).toBe("deny-all");
	});

	it("never stores a credential in Redis state", async () => {
		const { backend, kv } = createHarness();
		await backend.acquireSlot(runInput("r1"));

		const stored = JSON.stringify([
			await kv.get(`sbx:${NAME}`),
			await kv.get("run-slot:r1"),
		]);
		expect(stored).not.toMatch(/ghs_minted|sk-ant-secret/);
	});
});
