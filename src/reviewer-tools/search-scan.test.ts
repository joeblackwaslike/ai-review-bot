import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { search } from "./search.js";
import type { Workspace } from "./types.js";

vi.mock("node:fs", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs")>();
	return {
		...real,
		readFileSync: ((path: string, ...rest: unknown[]) => {
			if (String(path).endsWith("locked.txt")) {
				throw Object.assign(new Error("denied /secret/path"), {
					code: "EACCES",
				});
			}
			return (real.readFileSync as (...a: unknown[]) => unknown)(path, ...rest);
		}) as typeof real.readFileSync,
	};
});

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

describe("search scan failures", () => {
	it("notes a file that could not be scanned and drops its matches", async () => {
		const repo = await makeFixtureRepo({
			"locked.txt": "needle body-text\n",
			"ok.txt": "needle\n",
		});
		dirs.push(repo.dir);
		const ws: Workspace = {
			headRoot: repo.dir,
			baseRoot: async () => repo.dir,
			renamedFrom: () => undefined,
			excluded: () => false,
			skippedPaths: [],
			trusted: true,
		};
		const page = await search({ ws }, { pattern: "needle", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.path)).toEqual(["ok.txt"]);
		expect(page.notes).toContain(
			"1 files skipped: could not be scanned (EACCES: locked.txt)",
		);
		expect(JSON.stringify(page.notes)).not.toContain("body-text");
		expect(JSON.stringify(page.notes)).not.toContain("/secret/path");
	});
});
