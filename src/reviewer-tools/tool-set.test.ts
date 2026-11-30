import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";
import { createReviewerTools, type Readiness } from "./tool-set.js";
import type { SymbolBackend, Workspace } from "./types.js";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

const allReady: Readiness = {
	files: true,
	search_head: true,
	symbols_head: true,
};

const backend: SymbolBackend = {
	available: () => "ready",
	symbols: async () => [],
	find: async () => [],
	references: async () => [],
};

async function setup(
	over: Partial<Workspace> = {},
	envOver: Record<string, unknown> = {},
) {
	const repo = await makeFixtureRepo({ "a.ts": "one\ntwo\nthree\n" });
	dirs.push(repo.dir);
	const ws: Workspace = {
		headRoot: repo.dir,
		baseRoot: async () => repo.dir,
		renamedFrom: () => undefined,
		excluded: () => false,
		skippedPaths: [],
		trusted: true,
		...over,
	};
	return createReviewerTools({
		blobs: gitShowReader(repo.dir, repo),
		ws,
		symbols: backend,
		...envOver,
	});
}

const call = async (
	set: Awaited<ReturnType<typeof setup>>,
	name: string,
	input: unknown,
	toolCallId = `id-${Math.random()}`,
) => {
	const t = set.tools[name] as unknown as {
		execute: (i: unknown, o: { toolCallId: string }) => Promise<string>;
	};
	const wrapped = await t.execute(input, { toolCallId });
	const body = wrapped.split("\n").slice(1, -1).join("\n");
	return JSON.parse(body) as Record<string, unknown>;
};

const readA = { path: "a.ts", ref: "head" };

describe("activeTools", () => {
	it("offers a tool only after its head capability is ready", async () => {
		const set = await setup();
		expect(
			set.activeTools({ files: true, search_head: false, symbols_head: false }),
		).toEqual(["read_file"]);
		expect(set.activeTools(allReady)).toEqual([
			"read_file",
			"search",
			"symbols_overview",
			"find_symbol",
			"find_references",
		]);
	});

	it("offers read_file alone for an untrusted workspace with no checkout", async () => {
		const set = await setup({ trusted: false, headRoot: "" });
		expect(set.activeTools(allReady)).toEqual(["read_file"]);
	});
});

describe("call cap", () => {
	it("returns calls_exhausted on the 13th call", async () => {
		const set = await setup();
		for (let i = 0; i < 12; i++) {
			expect((await call(set, "read_file", readA)).error).toBeUndefined();
		}
		expect((await call(set, "read_file", readA)).error).toBe("calls_exhausted");
	});

	it("cannot pass 12 with eight parallel calls in two steps", async () => {
		const set = await setup();
		const step = () =>
			Promise.all(
				Array.from({ length: 8 }, () => call(set, "read_file", readA)),
			);
		const results = [...(await step()), ...(await step())];
		expect(results.filter((r) => r.error === undefined)).toHaveLength(12);
		expect(results.filter((r) => r.error === "calls_exhausted")).toHaveLength(
			4,
		);
	});

	it("does not count a warming_up result against the cap", async () => {
		const set = await setup(
			{ baseRoot: async () => "warming_up" },
			{ maxCalls: 1 },
		);
		const warm = await call(set, "search", { pattern: "one", ref: "base" });
		expect(warm.error).toBe("warming_up");
		expect((await call(set, "read_file", readA)).error).toBeUndefined();
		expect((await call(set, "read_file", readA)).error).toBe("calls_exhausted");
	});
});

describe("ledger", () => {
	it("records the call id, input and returned line numbers", async () => {
		const set = await setup();
		await call(set, "read_file", readA, "tc-1");
		const entry = set.ledger.get("tc-1");
		expect(entry?.tool).toBe("read_file");
		expect(entry?.input).toEqual(readA);
		expect(entry?.returned).toEqual([
			{ path: "a.ts", line: 1 },
			{ path: "a.ts", line: 2 },
			{ path: "a.ts", line: 3 },
		]);
		expect(set.ledger.count()).toBe(1);
	});

	it("records search match paths and lines", async () => {
		const set = await setup();
		await call(set, "search", { pattern: "two", ref: "head" }, "tc-2");
		expect(set.ledger.get("tc-2")?.returned).toEqual([
			{ path: "a.ts", line: 2 },
		]);
	});
});

describe("timeout and nonce", () => {
	it("returns timeout when a tool outlives toolTimeoutMs", async () => {
		const slow: SymbolBackend = {
			...backend,
			symbols: () => new Promise(() => {}),
		};
		const set = await setup({}, { symbols: slow, toolTimeoutMs: 20 });
		const out = await call(set, "symbols_overview", {
			path: "a.ts",
			ref: "head",
		});
		expect(out.error).toBe("timeout");
	});

	it("wraps every result with a nonce from the injected source", async () => {
		let n = 0;
		const set = await setup({}, { nonce: () => `fixed${++n}` });
		const t = set.tools.read_file as unknown as {
			execute: (i: unknown, o: { toolCallId: string }) => Promise<string>;
		};
		const a = await t.execute(readA, { toolCallId: "x" });
		const b = await t.execute(readA, { toolCallId: "y" });
		expect(a.startsWith("<<untrusted-fixed1>>")).toBe(true);
		expect(b.startsWith("<<untrusted-fixed2>>")).toBe(true);
	});
});

const slowBase = { baseRoot: () => new Promise<string>(() => {}) };
const hangs: SymbolBackend = {
	...backend,
	symbols: () => new Promise(() => {}),
};
const baseSearch = { pattern: "one", ref: "base" };

describe("tool availability", () => {
	it("refuses a search call with no checkout without using the cap", async () => {
		const set = await setup({ trusted: false, headRoot: "" }, { maxCalls: 1 });
		const out = await call(
			set,
			"search",
			{ pattern: "one", ref: "head" },
			"s1",
		);
		expect(out).toEqual({ error: "bad_args", message: "tool not available" });
		expect(set.ledger.get("s1")?.returned).toEqual([]);
		expect((await call(set, "read_file", readA)).error).toBeUndefined();
	});

	it("refuses a symbol call before symbols_head is ready", async () => {
		const set = await setup(
			{},
			{
				ready: () => ({ files: true, search_head: true, symbols_head: false }),
			},
		);
		const out = await call(set, "find_symbol", { name: "x", ref: "head" });
		expect(out.error).toBe("bad_args");
		expect(set.ledger.count()).toBe(1);
	});

	it("returns no active tools once the cap is reached", async () => {
		const set = await setup({}, { maxCalls: 1 });
		expect(set.exhausted()).toBe(false);
		await call(set, "read_file", readA);
		expect(set.exhausted()).toBe(true);
		expect(set.activeTools(allReady)).toEqual([]);
	});
});

describe("timeouts", () => {
	it("returns warming_up and refunds the call when a base call times out", async () => {
		const set = await setup(slowBase, { maxCalls: 1, toolTimeoutMs: 20 });
		const out = await call(set, "search", baseSearch);
		expect(out.error).toBe("warming_up");
		expect(set.exhausted()).toBe(false);
	});

	it("counts a head-side timeout against the cap", async () => {
		const set = await setup(
			{},
			{ symbols: hangs, maxCalls: 1, toolTimeoutMs: 20 },
		);
		const head = { path: "a.ts", ref: "head" };
		expect((await call(set, "symbols_overview", head)).error).toBe("timeout");
		expect((await call(set, "read_file", readA)).error).toBe("calls_exhausted");
	});

	it("under-uses the cap when two parallel warming_up calls both refund", async () => {
		const set = await setup(slowBase, { maxCalls: 1, toolTimeoutMs: 20 });
		const both = await Promise.all([
			call(set, "search", baseSearch),
			call(set, "search", baseSearch),
		]);
		expect(both.map((r) => r.error)).toEqual(["warming_up", "calls_exhausted"]);
		expect(set.exhausted()).toBe(false);
	});

	it("clears the timer after a successful call", async () => {
		vi.useFakeTimers();
		try {
			const set = await setup();
			await call(set, "read_file", readA);
			expect(vi.getTimerCount()).toBe(0);
		} finally {
			vi.useRealTimers();
		}
	});

	it("stops a tool when the env abort signal fires", async () => {
		const controller = new AbortController();
		controller.abort();
		const set = await setup({}, { signal: controller.signal });
		const out = await call(set, "search", { pattern: "one", ref: "head" });
		expect(out.error).toBe("tool_failed");
	});
});

describe("ledger contents", () => {
	it("holds empty returned for error, timeout and calls_exhausted results", async () => {
		const set = await setup(
			{},
			{ symbols: hangs, maxCalls: 2, toolTimeoutMs: 20 },
		);
		await call(set, "read_file", { path: "missing.ts", ref: "head" }, "e");
		await call(set, "symbols_overview", { path: "a.ts", ref: "head" }, "t");
		await call(set, "read_file", readA, "x");
		for (const id of ["e", "t", "x"]) {
			expect(set.ledger.get(id)?.returned).toEqual([]);
		}
	});

	it("records the path actually read for a renamed base file", async () => {
		const set = await setup({
			renamedFrom: (p: string) => (p === "b.ts" ? "a.ts" : undefined),
		});
		await call(set, "read_file", { path: "./b.ts", ref: "base" }, "r");
		expect(set.ledger.get("r")?.returned[0]).toEqual({ path: "a.ts", line: 1 });
	});

	it("records every line of a find_symbol source range", async () => {
		const decl = { name: "f", path: "a.ts", line: 1, end: 2, kind: "function" };
		const set = await setup(
			{},
			{ symbols: { ...backend, find: async () => [decl] } },
		);
		await call(set, "find_symbol", { name: "f", ref: "head" }, "f");
		expect(set.ledger.get("f")?.returned).toEqual([
			{ path: "a.ts", line: 1 },
			{ path: "a.ts", line: 2 },
		]);
	});
});
