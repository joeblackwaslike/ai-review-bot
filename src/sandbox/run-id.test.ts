import { describe, expect, it } from "vitest";
import { newRunId } from "./run-id.js";

describe("newRunId", () => {
	it("makes 26-character Crockford ULIDs that sort by time", () => {
		const a = newRunId(1_700_000_000_000);
		const b = newRunId(1_700_000_000_001);
		expect(a).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
		expect(a < b).toBe(true);
	});

	it("encodes the given time in its first 10 characters and sorts by it", () => {
		const decode = (id: string) =>
			[...id.slice(0, 10)].reduce(
				(acc, ch) => acc * 32 + "0123456789ABCDEFGHJKMNPQRSTVWXYZ".indexOf(ch),
				0,
			);
		const times = [0, 1, 31, 32, 2 ** 40, 1_700_000_000_000, 1_700_000_000_001];
		const ids = times.map((t) => newRunId(t));
		expect(ids.map(decode)).toEqual(times);
		expect([...ids].sort()).toEqual(ids);
	});

	it("does not repeat across 1000 ids made in the same millisecond", () => {
		const ids = new Set(
			Array.from({ length: 1000 }, () => newRunId(1_700_000_000_000)),
		);
		expect(ids.size).toBe(1000);
	});
});
