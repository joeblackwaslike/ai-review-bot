import { describe, expect, it, vi } from "vitest";
import { paginate, paginateWindow } from "./paging.js";
import type { Page } from "./types.js";

const all = Array.from({ length: 10 }, (_, i) => i);
const opts = { defaultLimit: 4, maxLimit: 6 };

describe("paginate", () => {
	it("joins pages back into the full list", () => {
		const out: number[] = [];
		let offset: number | null = 0;
		while (offset !== null) {
			const page: Page<number> = paginate(all, { ...opts, offset });
			out.push(...page.items);
			offset = page.next_offset;
		}
		expect(out).toEqual(all);
	});

	it("returns a null next_offset on the last page", () => {
		const page = paginate(all, { ...opts, offset: 8 });
		expect(page.items).toEqual([8, 9]);
		expect(page.next_offset).toBeNull();
		expect(page.returned).toBe(2);
	});

	it("returns an empty page with the total when offset is past the end", () => {
		const page = paginate(all, { ...opts, offset: 50 });
		expect(page.items).toEqual([]);
		expect(page.total).toBe(10);
		expect(page.next_offset).toBeNull();
		expect(page.offset).toBe(50);
	});

	it("clamps an oversize limit and reports the cap", () => {
		const page = paginate(all, { ...opts, limit: 100 });
		expect(page.limit).toBe(6);
		expect(page.items).toHaveLength(6);
		expect(page.next_offset).toBe(6);
	});

	it("uses the default limit and carries total_exact and notes", () => {
		const page = paginate(all, { ...opts, totalExact: false, notes: ["n"] });
		expect(page.limit).toBe(4);
		expect(page.total_exact).toBe(false);
		expect(page.notes).toEqual(["n"]);
	});

	it("defaults total_exact to true and notes to empty", () => {
		const page = paginate(all, opts);
		expect(page.total_exact).toBe(true);
		expect(page.notes).toEqual([]);
	});

	it.each([
		["NaN", Number.NaN],
		["Infinity", Number.POSITIVE_INFINITY],
		["-Infinity", Number.NEGATIVE_INFINITY],
	])("falls back to defaults for %s offset and limit", (_, bad) => {
		const page = paginate(all, { ...opts, offset: bad, limit: bad });
		expect(page.offset).toBe(0);
		expect(page.limit).toBe(4);
		expect(page.items).toEqual([0, 1, 2, 3]);
		expect(page.next_offset).toBe(4);
	});

	it("floors fractional offset and limit", () => {
		const page = paginate(all, { ...opts, offset: 1.9, limit: 2.9 });
		expect(page.offset).toBe(1);
		expect(page.items).toEqual([1, 2]);
	});

	it("treats a negative offset as zero", () => {
		expect(paginate(all, { ...opts, offset: -5 }).offset).toBe(0);
	});

	it.each([0, -3])("raises limit %i to 1 and notes it", (limit) => {
		const page = paginate(all, { ...opts, limit });
		expect(page.limit).toBe(1);
		expect(page.notes).toContain("limit clamped to 1");
	});

	it("notes when the limit is clamped to the cap", () => {
		const page = paginate(all, { ...opts, limit: 100 });
		expect(page.notes).toContain("limit clamped to 6");
	});

	it("does not mutate or alias the caller's notes", () => {
		const notes = ["n"];
		const page = paginate(all, { ...opts, limit: 100, notes });
		expect(notes).toEqual(["n"]);
		expect(page.notes).not.toBe(notes);
	});
});

describe("paginateWindow", () => {
	it("fetches only the requested range", () => {
		const fetch = vi.fn((start: number, end: number) =>
			Array.from({ length: end - start }, (_, i) => start + i),
		);
		const page = paginateWindow(1_000_000, fetch, { ...opts, offset: 20 });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(20, 24);
		expect(page).toMatchObject({
			total: 1_000_000,
			offset: 20,
			limit: 4,
			next_offset: 24,
		});
	});

	it("does not fetch past the total", () => {
		const fetch = vi.fn((start: number, end: number) => all.slice(start, end));
		paginateWindow(10, fetch, { ...opts, offset: 8 });
		expect(fetch).toHaveBeenCalledExactlyOnceWith(8, 10);
	});
});
