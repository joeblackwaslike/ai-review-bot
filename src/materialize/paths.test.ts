import { describe, expect, it, vi } from "vitest";
import { layoutFor } from "./paths.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

describe("layoutFor", () => {
	it("derives the spec section 3 paths from the root", () => {
		const l = layoutFor("/r");
		expect(l.root).toBe("/r");
		expect(l.cacheDir(42)).toBe("/r/git/42.git");
		expect(l.wtDir(42, 1)).toBe("/r/wt/42/wt-1");
		expect(l.jobDir("run1")).toBe("/r/jobs/run1");
		expect(l.tmpDir).toBe("/r/tmp");
		expect(l.lockDir).toBe("/r/locks");
	});

	it("derives worktree ready and meta paths", () => {
		const l = layoutFor("/r");
		expect(l.wtReady(42, 1)).toBe("/r/wt/42/wt-1.ready");
		expect(l.wtMeta(42, 1)).toBe("/r/meta/42/wt-1.json");
	});

	it.each([0, -1, 1.5, Number.NaN])("worktree paths reject repoId %j", (id) => {
		const l = layoutFor("/r");
		expect(() => l.wtDir(id, 1)).toThrow(/invalid repoId/);
		expect(() => l.wtReady(id, 1)).toThrow(/invalid repoId/);
		expect(() => l.wtMeta(id, 1)).toThrow(/invalid repoId/);
	});

	it.each([0, -1, 1.5, Number.NaN])("worktree paths reject index %j", (n) => {
		expect(() => layoutFor("/r").wtDir(1, n)).toThrow(/invalid worktree index/);
		expect(() => layoutFor("/r").wtMeta(1, n)).toThrow(
			/invalid worktree index/,
		);
	});

	it.each([
		"",
		".",
		"..",
		"../x",
		"a/b",
		"a b",
	])("jobDir rejects the run id %j", (runId) => {
		expect(() => layoutFor("/r").jobDir(runId)).toThrow(/invalid run id/);
	});

	it("places python envs under py-envs/<repoId>/<envkey>", () => {
		const l = layoutFor("/r");
		expect(l.pyEnvsRoot(7)).toBe("/r/py-envs/7");
		expect(l.pyEnvDir(7, "0123456789abcdef")).toBe(
			"/r/py-envs/7/0123456789abcdef",
		);
	});

	it.each([
		"",
		"0123456789ABCDEF",
		"0123456789abcde",
		"0123456789abcdef0",
		"../123456789abcde",
		"0123456789abcde/",
	])("pyEnvDir rejects the envkey %j", (envkey) => {
		expect(() => layoutFor("/r").pyEnvDir(7, envkey)).toThrow(/invalid envkey/);
	});

	it.each([0, -1, 1.5])("pyEnvsRoot rejects repoId %j", (repoId) => {
		expect(() => layoutFor("/r").pyEnvsRoot(repoId)).toThrow(/invalid repoId/);
	});
});
