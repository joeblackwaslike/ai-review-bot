import { describe, expect, it } from "vitest";
import { newRunId } from "./run-id.js";

describe("newRunId", () => {
	it("makes 26-character Crockford ULIDs that sort by time", () => {
		const a = newRunId(1_700_000_000_000);
		const b = newRunId(1_700_000_000_001);
		expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(a < b).toBe(true);
	});

	it("does not repeat across 1000 ids made in the same millisecond", () => {
		const ids = new Set(
			Array.from({ length: 1000 }, () => newRunId(1_700_000_000_000)),
		);
		expect(ids.size).toBe(1000);
	});
});
