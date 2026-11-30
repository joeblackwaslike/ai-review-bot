import { describe, expect, it } from "vitest";
import {
	blocksVerdict,
	suppressInReview,
	suppressOpenRestatements,
	suppressSettled,
} from "./suppress.js";
import { isSettled, type LedgerEntry } from "./types.js";

const settled: LedgerEntry = {
	id: "e1",
	round: 1,
	path: "src/a.ts",
	line: 10,
	severity: "P1",
	title: "`listFindings` drops the body column in the SQL query",
	status: "rejected",
	decidedBy: "author",
	reason: "intentional",
	evidence: [],
};
const repeat = {
	path: "src/a.ts",
	line: 12,
	title: "`listFindings` drops the body column in the SQL query",
};
const fresh = {
	path: "src/z.ts",
	line: 1,
	title: "Unrelated race condition in cache invalidation",
};

describe("suppressSettled", () => {
	it("preserves order and pairs suppressed findings with their entry", () => {
		const other = { ...fresh, line: 2 };
		const { kept, suppressed } = suppressSettled(
			[fresh, repeat, other],
			[settled],
		);
		expect(kept).toEqual([fresh, other]);
		expect(suppressed).toEqual([{ finding: repeat, entry: settled }]);
	});
});

describe("suppressInReview", () => {
	it("downgrades REQUEST_CHANGES to COMMENT when everything is suppressed", () => {
		const review = {
			event: "REQUEST_CHANGES",
			general_findings: [],
			inline_comments: [repeat],
		};
		const out = suppressInReview(review, [settled]);
		expect(out.review.event).toBe("COMMENT");
		expect(out.review.inline_comments).toEqual([]);
		expect(out.suppressed).toHaveLength(1);
		expect(review.event).toBe("REQUEST_CHANGES");
	});

	it("keeps REQUEST_CHANGES when one finding survives", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [fresh],
				inline_comments: [repeat],
			},
			[settled],
		);
		expect(out.review.event).toBe("REQUEST_CHANGES");
		expect(out.review.general_findings).toEqual([fresh]);
	});
});

const open: LedgerEntry = {
	...settled,
	id: "r0:c11:0",
	status: "open",
	decidedBy: null,
	reason: null,
};
const generalOpen: LedgerEntry = {
	...open,
	id: "r0:body:0",
	path: null,
	line: null,
	severity: "P3",
	title: "README example still uses the removed flag name",
};
const generalRepeat = {
	path: null,
	line: null,
	severity: "P3",
	title: "README example still uses the removed flag name",
};

describe("suppressOpenRestatements", () => {
	it("drops a restatement of an open entry and never matches a settled one", () => {
		const out = suppressOpenRestatements([repeat, fresh], [settled, open]);
		expect(out.kept).toEqual([fresh]);
		expect(out.suppressed).toEqual([{ finding: repeat, entry: open }]);
		expect(suppressOpenRestatements([repeat], [settled]).kept).toEqual([
			repeat,
		]);
	});

	it("matches an inline restatement of a routed off-diff finding by its location suffix", () => {
		const routed: LedgerEntry = {
			...open,
			id: "r0:body:1",
			path: null,
			line: null,
			title: "Retry loop never backs off on 429 (`src/a.ts:40`)",
		};
		const restated = {
			path: "src/a.ts",
			line: 40,
			severity: "P1",
			title: "Retry loop never backs off on 429",
		};
		const out = suppressOpenRestatements([restated], [routed]);
		expect(out.kept).toEqual([]);
		expect(out.suppressed[0]?.entry.id).toBe("r0:body:1");
	});
});

describe("suppressOpenRestatements and the verdict", () => {
	const title = "Retry loop never backs off on rate limited responses";
	const pathless = (severity: string): LedgerEntry => ({
		id: "g1",
		round: 1,
		path: null,
		line: null,
		severity,
		title,
		status: "open",
		decidedBy: null,
		reason: null,
		evidence: [],
	});
	const inlineRestatement = {
		path: "src/a.ts",
		line: 5,
		severity: "P2",
		title,
	};

	it("keeps an inline restatement of a pathless P2 entry, since the entry would not block", () => {
		const out = suppressOpenRestatements([inlineRestatement], [pathless("P2")]);
		expect(out.kept).toEqual([inlineRestatement]);
		expect(out.suppressed).toEqual([]);
	});

	it("still suppresses it when the pathless entry is P1 and blocks", () => {
		const out = suppressOpenRestatements([inlineRestatement], [pathless("P1")]);
		expect(out.kept).toEqual([]);
	});

	it("still suppresses a pathed restatement of a pathed entry", () => {
		const entry = { ...pathless("P2"), path: "src/a.ts", line: 5 };
		const out = suppressOpenRestatements([inlineRestatement], [entry]);
		expect(out.kept).toEqual([]);
	});

	it("does not downgrade the event when the inline restatement is kept", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [inlineRestatement],
			},
			[pathless("P2")],
		);
		expect(out.review.event).toBe("REQUEST_CHANGES");
		expect(out.review.inline_comments).toHaveLength(1);
	});
});

describe("suppressInReview with open entries", () => {
	it("drops an open restatement and reports it as restatedOpen", () => {
		const out = suppressInReview(
			{ event: "COMMENT", general_findings: [], inline_comments: [repeat] },
			[open],
		);
		expect(out.review.inline_comments).toEqual([]);
		expect(out.suppressed).toEqual([]);
		expect(out.restatedOpen).toEqual([{ finding: repeat, entry: open }]);
	});

	it("keeps REQUEST_CHANGES when the only finding restated a blocking open entry", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [repeat],
			},
			[open],
		);
		expect(out.review.inline_comments).toEqual([]);
		expect(out.review.event).toBe("REQUEST_CHANGES");
	});

	it("still downgrades when the open restatement is a general P3 and the rest were settled", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [generalRepeat],
				inline_comments: [repeat],
			},
			[settled, generalOpen],
		);
		expect(out.review.general_findings).toEqual([]);
		expect(out.review.event).toBe("COMMENT");
		expect(out.restatedOpen).toEqual([
			{ finding: generalRepeat, entry: generalOpen },
		]);
	});

	it("posts a P0 finding that restates a general P3 entry", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [{ ...generalRepeat, severity: "P0" }],
				inline_comments: [],
			},
			[generalOpen],
		);
		expect(out.review.general_findings).toHaveLength(1);
		expect(out.review.event).toBe("REQUEST_CHANGES");
	});
});

describe("blocksVerdict advisory", () => {
	it("never blocks an advisory finding, even with a path", () => {
		expect(
			blocksVerdict({ path: "a.ts", severity: "P2", advisory: true }),
		).toBe(false);
		expect(blocksVerdict({ path: "a.ts", severity: "P2" })).toBe(true);
	});

	it.each([
		"P0",
		"P1",
		"P2",
	])("never blocks an advisory %s finding, with or without a path", (severity) => {
		expect(blocksVerdict({ path: "a.ts", severity, advisory: true })).toBe(
			false,
		);
		expect(blocksVerdict({ path: null, severity, advisory: true })).toBe(false);
	});

	it("still blocks a non-advisory P0/P1 general finding", () => {
		expect(blocksVerdict({ path: null, severity: "P0" })).toBe(true);
		expect(blocksVerdict({ path: null, severity: "P1" })).toBe(true);
	});

	it("does not hold REQUEST_CHANGES for an advisory open restatement", () => {
		const advisoryOpen: LedgerEntry = { ...open, advisory: true };
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [{ ...repeat, severity: "P1", advisory: true }],
			},
			[advisoryOpen],
		);
		expect(out.review.inline_comments).toEqual([]);
		expect(out.restatedOpen).toHaveLength(1);
		expect(out.review.event).toBe("COMMENT");
	});
});

describe("acknowledged entries", () => {
	const acknowledged: LedgerEntry = {
		...open,
		id: "r0:c12:0",
		status: "acknowledged",
		decidedBy: "author",
		reason: "good catch, will fix",
	};

	it("suppresses a restatement and still holds the verdict", () => {
		expect(suppressSettled([repeat], [acknowledged]).kept).toEqual([repeat]);
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [repeat],
			},
			[acknowledged],
		);
		expect(out.review.inline_comments).toEqual([]);
		expect(out.review.event).toBe("REQUEST_CHANGES");
		expect(out.restatedOpen[0]?.entry.id).toBe("r0:c12:0");
	});

	it("is not settled", () => {
		expect(isSettled(acknowledged)).toBe(false);
	});
});

describe("declared repeats", () => {
	const declaredTo = (entry: LedgerEntry) => () => entry;
	const unrelated = { ...fresh, severity: "P2" };

	it("suppresses a declared repeat of an open entry that would not match by text and still holds the verdict", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [unrelated],
			},
			[open],
			declaredTo(open),
		);
		expect(out.review.inline_comments).toEqual([]);
		expect(out.restatedOpen).toEqual([{ finding: unrelated, entry: open }]);
		expect(out.review.event).toBe("REQUEST_CHANGES");
	});

	it("drops a declared repeat of a settled entry without holding", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [unrelated],
			},
			[settled],
			declaredTo(settled),
		);
		expect(out.review.inline_comments).toEqual([]);
		expect(out.suppressed).toEqual([{ finding: unrelated, entry: settled }]);
		expect(out.restatedOpen).toEqual([]);
		expect(out.review.event).toBe("COMMENT");
	});

	it("does not suppress a finding whose declared entry does not resolve", () => {
		const out = suppressInReview(
			{
				event: "REQUEST_CHANGES",
				general_findings: [],
				inline_comments: [unrelated],
			},
			[open],
			() => undefined,
		);
		expect(out.review.inline_comments).toEqual([unrelated]);
	});
});

describe("bare-fixed entries", () => {
	const bareFixed: LedgerEntry = {
		...settled,
		severity: "P2",
		status: "fixed",
		bare: true,
	};

	it("suppresses a P2 restatement", () => {
		const { kept } = suppressSettled(
			[{ ...repeat, severity: "P2" }],
			[bareFixed],
		);
		expect(kept).toEqual([]);
	});

	it("lets a P1 restatement post", () => {
		const finding = { ...repeat, severity: "P1" };
		const { kept } = suppressSettled([finding], [bareFixed]);
		expect(kept).toEqual([finding]);
	});

	it("still suppresses a P1 restatement of a commit-ref fix", () => {
		const { kept } = suppressSettled(
			[{ ...repeat, severity: "P1" }],
			[{ ...bareFixed, bare: undefined }],
		);
		expect(kept).toEqual([]);
	});
});

describe("open entry severity", () => {
	const p3 = { ...open, severity: "P3" };

	it("posts a P0 or P1 restatement more severe than the held entry", () => {
		for (const severity of ["P0", "P1"]) {
			const finding = { ...repeat, severity };
			expect(suppressOpenRestatements([finding], [p3]).kept).toEqual([finding]);
		}
	});

	it("holds a P0 restatement when an open P1 and an open P0 entry both match", () => {
		const p1 = { ...open, id: "a", severity: "P1" };
		const p0 = { ...open, id: "b", severity: "P0" };
		const finding = { ...repeat, severity: "P0" };
		expect(suppressOpenRestatements([finding], [p1, p0]).kept).toEqual([]);
		expect(suppressOpenRestatements([finding], [p0, p1]).kept).toEqual([]);
	});

	it("still holds a same-severity or lower restatement", () => {
		const same = { ...repeat, severity: "P3" };
		expect(suppressOpenRestatements([same], [p3]).kept).toEqual([]);
		const p1 = { ...open, severity: "P1" };
		const lower = { ...repeat, severity: "P2" };
		expect(suppressOpenRestatements([lower], [p1]).kept).toEqual([]);
		const equalP1 = { ...repeat, severity: "P1" };
		expect(suppressOpenRestatements([equalP1], [p1]).kept).toEqual([]);
	});
});

describe("declared bare-fixed entries", () => {
	it("keeps a P1 finding whose declared entry is bare fixed", () => {
		const bare: LedgerEntry = { ...settled, status: "fixed", bare: true };
		const finding = { ...repeat, severity: "P1" };
		const { kept, suppressed } = suppressSettled([finding], [bare], () => bare);
		expect(kept).toEqual([finding]);
		expect(suppressed).toEqual([]);
	});
});
