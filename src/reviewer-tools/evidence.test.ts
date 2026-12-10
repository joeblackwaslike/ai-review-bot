import { describe, expect, it } from "vitest";
import { checkEvidence, parseEvidence } from "./evidence.js";
import { createCallLedger } from "./ledger.js";

const LINE =
	'find_references("parseConfig", head): cli.ts:41, watch.ts:88, replay.ts:12';
const UNVERIFIED = "unverified: citation not found in call";

function ledgerWith(
	tool = "find_references",
	ref = "head",
	returned = [
		{ path: "cli.ts", line: 41 },
		{ path: "watch.ts", line: 88 },
		{ path: "replay.ts", line: 12 },
	],
	input: Record<string, unknown> = { name: "parseConfig" },
) {
	const ledger = createCallLedger();
	ledger.record("tc-1", tool, { ...input, ref }, returned);
	return ledger;
}

describe("parseEvidence", () => {
	it("parses the spec example line", () => {
		expect(parseEvidence(LINE)).toEqual({
			tool: "find_references",
			args: '"parseConfig"',
			ref: "head",
			cites: [
				{ path: "cli.ts", line: 41 },
				{ path: "watch.ts", line: 88 },
				{ path: "replay.ts", line: 12 },
			],
		});
	});

	it("keeps commas and parentheses inside a quoted argument", () => {
		const parsed = parseEvidence('search("foo(a, b)", base): src/x.ts:3');
		expect(parsed?.args).toBe('"foo(a, b)"');
		expect(parsed?.ref).toBe("base");
		expect(parsed?.cites).toEqual([{ path: "src/x.ts", line: 3 }]);
	});

	it("splits a path containing a colon on the last colon", () => {
		expect(parseEvidence("search(x, head): a:b.ts:7")?.cites).toEqual([
			{ path: "a:b.ts", line: 7 },
		]);
	});

	it("parses a line range", () => {
		expect(parseEvidence("read_file(a.ts, head): a.ts:2-5")?.cites).toEqual([
			{ path: "a.ts", line: 2, endLine: 5 },
		]);
	});

	it.each([
		"",
		"just some prose about the code",
		"find_references(x, head)",
		"find_references(x, head): ",
		"find_references(x, main): a.ts:1",
		"find_references(x, head): a.ts:0",
		"find_references(x, head): a.ts:-3",
		"find_references(x, head): a.ts:1.5",
		"find_references(x, head): a.ts:5-2",
		"find_references(x, head): a.ts",
		'find_references("unterminated, head): a.ts:1',
		"find_references(head): a.ts:1",
		"(x, head): a.ts:1",
		"))((::,,",
		"\u0000￿(\\",
	])("treats %j as not evidence", (text) => {
		expect(parseEvidence(text)).toBeUndefined();
	});

	it("rejects a line over 500 characters", () => {
		const long = `search(x, head): ${"a".repeat(500)}.ts:1`;
		expect(parseEvidence(long)).toBeUndefined();
	});
});

describe("checkEvidence", () => {
	it("keeps a fully matching line and marks it verified", () => {
		expect(checkEvidence(LINE, "tc-1", ledgerWith())).toEqual({
			evidence: LINE,
			verified: true,
		});
	});

	it("leaves free text unchanged", () => {
		expect(checkEvidence("seems fine to me", "tc-1", ledgerWith())).toEqual({
			evidence: "seems fine to me",
			verified: "free_text",
		});
	});

	it("replaces a line naming a call not in the ledger", () => {
		expect(checkEvidence(LINE, "tc-9", ledgerWith())).toEqual({
			evidence: UNVERIFIED,
			verified: false,
		});
	});

	it("replaces a parsed line with no call id", () => {
		expect(checkEvidence(LINE, undefined, ledgerWith()).evidence).toBe(
			UNVERIFIED,
		);
	});

	it("replaces a line citing a path:line the call did not return", () => {
		const line = 'find_references("parseConfig", head): cli.ts:41, other.ts:9';
		expect(checkEvidence(line, "tc-1", ledgerWith())).toEqual({
			evidence: UNVERIFIED,
			verified: false,
		});
	});

	it("replaces a line whose tool differs from the call's tool", () => {
		const line = 'search("parseConfig", head): cli.ts:41';
		expect(checkEvidence(line, "tc-1", ledgerWith()).verified).toBe(false);
	});

	it("replaces a line whose ref differs from the call's ref", () => {
		expect(
			checkEvidence(LINE, "tc-1", ledgerWith("find_references", "base"))
				.verified,
		).toBe(false);
	});

	it("replaces a line citing a call that returned nothing", () => {
		expect(
			checkEvidence(LINE, "tc-1", ledgerWith("find_references", "head", []))
				.verified,
		).toBe(false);
	});

	it("accepts a range when the call returned every line in it", () => {
		const ledger = ledgerWith(
			"read_file",
			"head",
			[2, 3, 4, 5].map((line) => ({ path: "a.ts", line })),
			{ path: "a.ts" },
		);
		expect(
			checkEvidence("read_file(a.ts, head): a.ts:2-5", "tc-1", ledger).verified,
		).toBe(true);
	});

	it("rejects a range when the call returned no line inside it", () => {
		const ledger = ledgerWith(
			"read_file",
			"head",
			[{ path: "a.ts", line: 9 }],
			{ path: "a.ts" },
		);
		expect(
			checkEvidence("read_file(a.ts, head): a.ts:2-5", "tc-1", ledger).verified,
		).toBe(false);
	});

	it("treats an over-long line that is not a tool call as free text", () => {
		const long = `note: ${"a".repeat(600)}.ts:1`;
		expect(checkEvidence(long, "tc-1", ledgerWith())).toEqual({
			evidence: long,
			verified: "free_text",
		});
	});

	it("never throws on garbage input", () => {
		const ledger = ledgerWith();
		const garbage = [
			"(((((((((",
			")))):::,,,",
			'"\\',
			"a(b, c): d:e:f:g",
			'x("\\"\\\\", head): a:1-',
			"\n\t\r",
			"toString(x, head): __proto__:1",
		];
		for (const text of garbage) {
			expect(() => checkEvidence(text, "tc-1", ledger)).not.toThrow();
			expect(() => checkEvidence(text, undefined, ledger)).not.toThrow();
		}
	});

	it("rejects a range the call covered only partly", () => {
		const ledger = ledgerWith(
			"read_file",
			"head",
			[
				{ path: "a.ts", line: 2 },
				{ path: "a.ts", line: 5 },
			],
			{ path: "a.ts" },
		);
		expect(
			checkEvidence("read_file(a.ts, head): a.ts:2-5", "tc-1", ledger).verified,
		).toBe(false);
	});

	it("rejects a huge range without looping over it", () => {
		const ledger = ledgerWith(
			"read_file",
			"head",
			[{ path: "a.ts", line: 3 }],
			{ path: "a.ts" },
		);
		expect(
			checkEvidence("read_file(a.ts, head): a.ts:1-999999999", "tc-1", ledger)
				.verified,
		).toBe(false);
	});

	it.each([
		"find_references(x, main): a.ts:1",
		"read_file(a.ts): a.ts:1",
		"find_references(x, head): a.ts:0",
		"find_references(x, head): a.ts:01",
		"find_references(x, head): a.ts:41,",
		"find_references(x, head): a.ts:41 (call site)",
		"find_references(x, head): a.ts:12:5",
		'find_references("x, head): a.ts:1',
		"find_references(x, head): a,b.ts:1",
		`  search(x, head): ${"a".repeat(600)}.ts:1`,
	])("replaces a near-miss tool-call line %j", (text) => {
		expect(checkEvidence(text, "tc-1", ledgerWith())).toEqual({
			evidence: UNVERIFIED,
			verified: false,
		});
	});

	it("replaces a line whose argument differs from the call's", () => {
		const ledger = createCallLedger();
		ledger.record("tc-2", "search", { pattern: "needle", ref: "head" }, [
			{ path: "x.ts", line: 5 },
		]);
		expect(
			checkEvidence('search("secret", head): x.ts:5', "tc-2", ledger).verified,
		).toBe(false);
		expect(
			checkEvidence('search("needle", head): x.ts:5', "tc-2", ledger).verified,
		).toBe(true);
	});
});

describe("checkEvidence escapes", () => {
	it("decodes escaped quotes and backslashes in a quoted argument", () => {
		const ledger = createCallLedger();
		ledger.record("tc-1", "search", { pattern: 'a"b', ref: "head" }, [
			{ path: "x.ts", line: 1 },
		]);
		expect(
			checkEvidence('search("a\\"b", head): x.ts:1', "tc-1", ledger).verified,
		).toBe(true);
	});
});

describe("checkEvidence primary argument", () => {
	const both = () =>
		ledgerWith("find_references", "head", undefined, {
			name: "parseConfig",
			path: "cli.ts",
		});

	it("verifies find_references that has both name and path by its name", () => {
		expect(checkEvidence(LINE, "tc-1", both()).verified).toBe(true);
	});

	it("rejects find_references citing a wrong name when path is also present", () => {
		const line = 'find_references("other", head): cli.ts:41';
		expect(checkEvidence(line, "tc-1", both()).verified).toBe(false);
		const byPath = 'find_references("cli.ts", head): cli.ts:41';
		expect(checkEvidence(byPath, "tc-1", both()).verified).toBe(false);
	});

	it("rejects a call whose input lacks the tool's primary argument", () => {
		const ledger = ledgerWith("find_references", "head", undefined, {});
		expect(checkEvidence(LINE, "tc-1", ledger).verified).toBe(false);
	});
});

describe("checkEvidence tool-like lines", () => {
	it.each([
		"see read_file(a.ts, head): a.ts:3",
		"as shown by read_file(a.ts, head): a.ts:3",
		'read_file("a.ts", head): a.ts:L12',
		'search("x", head): src/my file.ts:12',
	])("treats %j as unverified, not free text", (text) => {
		expect(checkEvidence(text, "tc-1", ledgerWith())).toEqual({
			evidence: UNVERIFIED,
			verified: false,
		});
	});

	it.each([
		"re.search(r'foo', s) at utils.py:12",
		"calls this.search(query) in a.ts",
		"search(es) were found in a.ts",
		"Search (case-insensitive) matched nothing",
		"the helper read_file(a.ts, head) is slow on big files",
	])("leaves prose %j as free text", (text) => {
		expect(checkEvidence(text, "tc-1", ledgerWith()).verified).toBe(
			"free_text",
		);
	});

	it("leaves a word that merely contains a tool name as free text", () => {
		expect(
			checkEvidence("my_search(x) is fine", "tc-1", ledgerWith()).verified,
		).toBe("free_text");
	});
});

describe("checkEvidence multi-argument citations", () => {
	it("verifies by the first cited argument and ignores the rest", () => {
		const ledger = ledgerWith(
			"find_symbol",
			"head",
			[{ path: "cli.ts", line: 3 }],
			{
				name: "parseConfig",
			},
		);
		expect(
			checkEvidence(
				"find_symbol(parseConfig, cli.ts, head): cli.ts:3",
				"tc-1",
				ledger,
			).verified,
		).toBe(true);
		expect(
			checkEvidence(
				"find_symbol(other, cli.ts, head): cli.ts:3",
				"tc-1",
				ledger,
			).verified,
		).toBe(false);
	});

	it("verifies search(foo, glob, head) against the pattern", () => {
		const ledger = createCallLedger();
		ledger.record("s", "search", { pattern: "foo", ref: "head" }, [
			{ path: "x.ts", line: 1 },
		]);
		expect(
			checkEvidence('search("foo", "*.ts", head): x.ts:1', "s", ledger)
				.verified,
		).toBe(true);
	});
});

describe("checkEvidence for moved_code", () => {
	const ledger = () => {
		const l = createCallLedger();
		l.record(
			"tc-1",
			"moved_code",
			{},
			[2, 3, 4].map((line) => ({ path: "b.ts", line })),
		);
		return l;
	};

	it("verifies a citation of lines the call returned", () => {
		expect(
			checkEvidence("moved_code(b.ts, head): b.ts:2-4", "tc-1", ledger()),
		).toEqual({ evidence: "moved_code(b.ts, head): b.ts:2-4", verified: true });
	});

	it("marks a citation of lines the call did not return as unverified", () => {
		expect(
			checkEvidence("moved_code(b.ts, head): b.ts:2-9", "tc-1", ledger()),
		).toEqual({ evidence: UNVERIFIED, verified: false });
	});

	it("marks a citation of a call that was never made as unverified", () => {
		expect(
			checkEvidence("moved_code(b.ts, head): b.ts:2-4", "tc-9", ledger()),
		).toEqual({ evidence: UNVERIFIED, verified: false });
	});
});

describe("checkEvidence for agent_instructions", () => {
	const ledger = () => {
		const l = createCallLedger();
		l.record(
			"tc-1",
			"agent_instructions",
			{ paths: ["a.ts"] },
			[1, 2, 3].map((line) => ({ path: "AGENTS.md", line })),
		);
		return l;
	};

	it("verifies a citation of instruction lines the call returned", () => {
		const line = "agent_instructions(a.ts, base): AGENTS.md:2-3";
		expect(checkEvidence(line, "tc-1", ledger())).toEqual({
			evidence: line,
			verified: true,
		});
	});

	it("marks a citation past the returned lines as unverified", () => {
		expect(
			checkEvidence(
				"agent_instructions(a.ts, base): AGENTS.md:2-9",
				"tc-1",
				ledger(),
			),
		).toEqual({ evidence: UNVERIFIED, verified: false });
	});
});

describe("checkEvidence for zero-argument tools", () => {
	const cases: [string, string][] = [
		["moved_code", "a.ts"],
		["agent_instructions", "AGENTS.md"],
		["ci_results", "a.ts"],
		["linked_work_item", "x.md"],
	];

	for (const [tool, path] of cases) {
		for (const call of [`${tool}()`, `${tool}(head)`, `${tool}(base)`]) {
			it(`verifies ${call} against the call's returned lines`, () => {
				const l = createCallLedger();
				l.record(
					"tc-1",
					tool,
					{},
					[1, 2, 3].map((line) => ({ path, line })),
				);
				const text = `${call}: ${path}:1-3`;
				expect(checkEvidence(text, "tc-1", l)).toEqual({
					evidence: text,
					verified: true,
				});
			});
		}

		it(`marks ${tool}() cited for a call that never happened as unverified`, () => {
			const text = `${tool}(head): ${path}:1`;
			expect(checkEvidence(text, "tc-9", createCallLedger())).toEqual({
				evidence: UNVERIFIED,
				verified: false,
			});
		});
	}

	it("still requires a ref-bearing tool to name a ref", () => {
		expect(parseEvidence("find_symbol(): a.ts:1")).toBeUndefined();
	});
});
