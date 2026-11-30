import { describe, expect, it } from "vitest";
import { layoutFor } from "./paths.js";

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
});
