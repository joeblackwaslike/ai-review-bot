import { describe, expect, it } from "vitest";
import { runMovedCode } from "./moved-code.js";
import type { GitRunner } from "./tool-set.js";

function fakeGit(
	handler: (args: string[]) => Promise<string> = async () => "",
): GitRunner & { calls: string[][] } {
	const calls: string[][] = [];
	return {
		baseSha: "b".repeat(40),
		headSha: "h".repeat(40),
		calls,
		run: async (args) => {
			calls.push(args);
			return handler(args);
		},
	};
}

const changed = new Set(["a.ts", "b.ts"]);
const origin = (over: Record<string, unknown> = {}) => ({
	path: "a.ts",
	start: 1,
	end: 10,
	...over,
});

describe("runMovedCode input validation", () => {
	const bad: [string, Record<string, unknown>][] = [
		["end before start", { start: 5, end: 4 }],
		["start 0", { start: 0, end: 3 }],
		["fractional start", { start: 1.5, end: 3 }],
		["NaN end", { start: 1, end: Number.NaN }],
		["201 lines", { start: 1, end: 201 }],
		["parent-directory path", { path: "../x" }],
		["absolute path", { path: "/etc/passwd" }],
		["unchanged path", { path: "z.ts" }],
	];

	it.each(
		bad,
	)("rejects an origin with %s without running git", async (_name, over) => {
		const git = fakeGit();
		const out = await runMovedCode(git, { origin: origin(over) }, changed);
		expect(out).toHaveProperty("error");
		expect(git.calls).toEqual([]);
	});

	it("accepts an origin of exactly 200 lines", async () => {
		const out = await runMovedCode(
			fakeGit(),
			{ origin: origin({ start: 1, end: 200 }) },
			changed,
		);
		expect(out).not.toHaveProperty("error");
	});

	it.each([
		["parent-directory", "../x"],
		["absolute", "/etc/passwd"],
		["unchanged", "z.ts"],
	])("rejects a %s path filter without running git", async (_name, path) => {
		const git = fakeGit();
		const out = await runMovedCode(git, { path }, changed);
		expect(out).toHaveProperty("error");
		expect(git.calls).toEqual([]);
	});

	it("rejects an already-aborted signal before running git", async () => {
		const git = fakeGit();
		const controller = new AbortController();
		controller.abort();
		await expect(
			runMovedCode(git, {}, changed, controller.signal),
		).rejects.toMatchObject({ name: "AbortError" });
		expect(git.calls).toEqual([]);
	});
});

describe("runMovedCode blame failure", () => {
	it("keeps the rename and move data and marks origins unavailable", async () => {
		const git = fakeGit(async (args) => {
			if (args.includes("blame")) throw new Error("fatal: no such path");
			return "";
		});
		const out = await runMovedCode(git, { origin: origin() }, changed);
		expect(out).not.toHaveProperty("error");
		const result = out as { origins_unavailable?: boolean; notes: string[] };
		expect(result.origins_unavailable).toBe(true);
		expect(result.notes.some((n) => n.includes("blame"))).toBe(true);
	});

	it("still rethrows when the caller aborted", async () => {
		const controller = new AbortController();
		const git = fakeGit(async (args) => {
			if (args.includes("blame")) {
				controller.abort();
				throw controller.signal.reason;
			}
			return "";
		});
		await expect(
			runMovedCode(git, { origin: origin() }, changed, controller.signal),
		).rejects.toBeDefined();
	});
});
