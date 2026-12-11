import { describe, expect, it } from "vitest";
import { z } from "zod";
import { findUnknownKeys } from "./unknown-keys.js";

const repo = z.object({
	version: z.literal(1),
	review: z.object({ minSeverity: z.string().optional() }).optional(),
	reviewers: z
		.record(z.string(), z.object({ enabled: z.boolean().optional() }))
		.optional(),
});
const operator = z.object({
	version: z.literal(1),
	review: z.object({ disabledSkills: z.array(z.string()).optional() }),
	reviewers: z.record(
		z.string(),
		z.object({ tiers: z.object({ a: z.string() }).optional() }),
	),
});
const find = (raw: unknown) => findUnknownKeys(raw, repo, operator);

describe("findUnknownKeys", () => {
	it("reports a nested key neither schema defines", () => {
		expect(find({ version: 1, review: { minSeverty: "P1" } })).toEqual([
			"review.minSeverty",
		]);
	});

	it("does not report a key only the operator schema defines", () => {
		expect(
			find({
				version: 1,
				review: { disabledSkills: ["x"] },
				reviewers: { claude: { tiers: { a: "b" } } },
			}),
		).toEqual([]);
	});

	it("reports an unknown root key", () => {
		expect(find({ version: 1, extra: 1 })).toEqual(["extra"]);
	});

	it("walks record values and ignores array contents", () => {
		expect(
			find({
				version: 1,
				reviewers: { claude: { nope: 1 } },
				review: { disabledSkills: [{ anything: 1 }] },
			}),
		).toEqual(["reviewers.claude.nope"]);
	});

	it("returns nothing for non-object input", () => {
		expect(find(null)).toEqual([]);
		expect(find([1])).toEqual([]);
	});

	it("sorts and caps at five", () => {
		const raw: Record<string, number> = { version: 1 };
		for (const k of ["g", "f", "e", "d", "c", "b", "a"]) raw[k] = 1;
		expect(find(raw)).toEqual(["a", "b", "c", "d", "e"]);
	});

	it("does not report a key only the repo schema defines", () => {
		const repoOnly = z.object({
			version: z.literal(1),
			review: z.object({ ignorePaths: z.array(z.string()).optional() }),
		});
		expect(
			findUnknownKeys(
				{ version: 1, review: { ignorePaths: ["gen/**"] } },
				repoOnly,
				operator,
			),
		).toEqual([]);
	});
});
