import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { checkEvidence } from "./evidence.js";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";
import { createReviewerTools } from "./tool-set.js";
import type { SymbolBackend } from "./types.js";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

const decl = { name: "f", path: "a.ts", line: 1, end: 3, kind: "function" };
const backend: SymbolBackend = {
	available: () => "ready",
	symbols: async () => [],
	find: async () => [decl],
	references: async () => [],
};

async function setup() {
	const repo = await makeFixtureRepo({ "a.ts": "one\ntwo\nthree\n" });
	dirs.push(repo.dir);
	return createReviewerTools({
		blobs: gitShowReader(repo.dir, repo),
		ws: {
			headRoot: repo.dir,
			baseRoot: async () => repo.dir,
			renamedFrom: () => undefined,
			excluded: () => false,
			skippedPaths: [],
			trusted: true,
		},
		symbols: backend,
	});
}

const run = async (
	set: Awaited<ReturnType<typeof setup>>,
	name: string,
	input: unknown,
	toolCallId: string,
) => {
	const t = set.tools[name] as unknown as {
		execute: (i: unknown, o: { toolCallId: string }) => Promise<string>;
	};
	await t.execute(input, { toolCallId });
};

describe("checkEvidence against the real tool set", () => {
	it("verifies a normalized or raw path after a ./ call", async () => {
		const set = await setup();
		await run(set, "read_file", { path: "./a.ts", ref: "head" }, "rf-1");
		for (const line of [
			"read_file(a.ts, head): a.ts:3",
			'read_file("a.ts", head): a.ts:3',
			'read_file("./a.ts", head): a.ts:3',
			'read_file("./a.ts", head): ./a.ts:3',
		]) {
			expect(checkEvidence(line, "rf-1", set.ledger).verified).toBe(true);
		}
	});

	it("rejects a line the call did not return", async () => {
		const set = await setup();
		await run(set, "read_file", { path: "./a.ts", ref: "head" }, "rf-1");
		expect(
			checkEvidence("read_file(a.ts, head): a.ts:99", "rf-1", set.ledger)
				.verified,
		).toBe(false);
	});

	it("verifies a find_symbol range citation", async () => {
		const set = await setup();
		await run(set, "find_symbol", { name: "f", ref: "head" }, "fs-1");
		expect(
			checkEvidence('find_symbol("f", head): a.ts:1-3', "fs-1", set.ledger)
				.verified,
		).toBe(true);
		expect(
			checkEvidence('find_symbol("f", head): a.ts:1-4', "fs-1", set.ledger)
				.verified,
		).toBe(false);
	});
});

describe("checkEvidence after a renamed base read", () => {
	const lines = `${Array.from({ length: 12 }, (_, i) => `line${i + 1}`).join("\n")}\n`;

	async function renamed() {
		const repo = await makeFixtureRepo({ "a.ts": lines });
		dirs.push(repo.dir);
		return createReviewerTools({
			blobs: gitShowReader(repo.dir, repo),
			ws: {
				headRoot: repo.dir,
				baseRoot: async () => repo.dir,
				renamedFrom: (p: string) => (p === "b.ts" ? "a.ts" : undefined),
				excluded: () => false,
				skippedPaths: [],
				trusted: true,
			},
			symbols: backend,
		});
	}

	it("verifies a cite of the requested path and of the old path", async () => {
		const set = await renamed();
		await run(
			set,
			"read_file",
			{ path: "b.ts", ref: "base", limit: 12 },
			"rf-1",
		);
		for (const cite of ["b.ts:10", "a.ts:10"]) {
			expect(
				checkEvidence(`read_file("b.ts", base): ${cite}`, "rf-1", set.ledger)
					.verified,
			).toBe(true);
		}
	});

	it("notes the old path on the page", async () => {
		const set = await renamed();
		const t = set.tools.read_file as unknown as {
			execute: (i: unknown, o: { toolCallId: string }) => Promise<string>;
		};
		const out = await t.execute(
			{ path: "b.ts", ref: "base" },
			{ toolCallId: "n" },
		);
		expect(out).toContain("read base path a.ts (renamed from)");
	});
});
