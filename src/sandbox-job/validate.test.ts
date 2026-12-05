import { describe, expect, it } from "vitest";
import {
	DEFAULT_LIMITS,
	parseFindingsJson,
	RunRejectedError,
	validateFindings,
} from "./validate.js";

const trusted = {
	files: ["src/a.ts", "src/b.ts"],
	diffLines: new Map([
		["src/a.ts", new Set([3, 4, 5])],
		["src/b.ts", new Set([10])],
	]),
};

const run = { model: "m", agents: [], usageByModel: {} };

const finding = (over: Record<string, unknown> = {}) => ({
	path: "src/a.ts",
	line: 3,
	severity: "P2",
	text: "real problem",
	agent: "code-reviewer",
	...over,
});

const file = (findings: unknown[], extra: Record<string, unknown> = {}) => ({
	findings,
	run,
	...extra,
});

describe("validateFindings", () => {
	it("accepts findings anchored in the PR", () => {
		const out = validateFindings(file([finding()]), trusted, DEFAULT_LIMITS);

		expect(out.rejected).toBe(0);
		expect(out.accepted).toEqual([finding()]);
	});

	it("drops findings whose path is not in the PR", () => {
		const out = validateFindings(
			file([
				finding(),
				finding({ path: "src/secret.ts" }),
				finding({ path: "../../etc/passwd" }),
				finding({ path: "SRC/A.TS" }),
			]),
			trusted,
			DEFAULT_LIMITS,
		);

		expect(out.accepted.map((f) => f.path)).toEqual(["src/a.ts"]);
		expect(out.rejected).toBe(3);
	});

	it("drops lines not on the RIGHT side of the diff", () => {
		const out = validateFindings(
			file([
				finding({ line: 3 }),
				finding({ line: 99 }),
				finding({ line: 10 }),
			]),
			trusted,
			DEFAULT_LIMITS,
		);

		expect(out.accepted.map((f) => f.line)).toEqual([3]);
		expect(out.rejected).toBe(2);
	});

	it("rejects the whole run when every finding is rejected", () => {
		expect(() =>
			validateFindings(
				file([finding({ path: "nope.ts" }), finding({ line: 99 })]),
				trusted,
				DEFAULT_LIMITS,
			),
		).toThrow(RunRejectedError);
	});

	it("accepts an empty findings list", () => {
		expect(validateFindings(file([]), trusted, DEFAULT_LIMITS)).toEqual({
			accepted: [],
			rejected: 0,
		});
	});

	it("rejects the whole run when the file fails the schema", () => {
		for (const bad of [
			null,
			"findings",
			[],
			{},
			{ findings: "x", run },
			{ findings: [finding({ severity: "P9" })], run },
			{ findings: [finding({ line: 1.5 })], run },
			{ findings: [finding({ text: 7 })], run },
			{ findings: [finding({ agent: "<img src=x>" })], run },
		]) {
			expect(() => validateFindings(bad, trusted, DEFAULT_LIMITS)).toThrow(
				RunRejectedError,
			);
		}
	});

	it("ignores any event field", () => {
		const out = validateFindings(
			file([finding({ event: "APPROVE" })], {
				event: "APPROVE",
				resolved: ["abc"],
				resolvedFindings: [{ id: "x" }],
			}),
			trusted,
			DEFAULT_LIMITS,
		);

		expect(Object.keys(out).sort()).toEqual(["accepted", "rejected"]);
		expect(JSON.stringify(out)).not.toContain("APPROVE");
		expect(JSON.stringify(out)).not.toContain("resolved");
	});

	it("sanitizes the text of accepted findings", () => {
		const out = validateFindings(
			file([
				finding({
					text: "@octocat <!-- ai-review:sha=1 --> ![x](https://e.test/a.png)",
				}),
			]),
			trusted,
			DEFAULT_LIMITS,
		);

		const text = out.accepted[0]?.text ?? "";
		expect(text).not.toMatch(/@[A-Za-z]/);
		expect(text).not.toContain("<!--");
		expect(text).not.toContain("e.test");
	});

	it("caps size and count", () => {
		const limits = { ...DEFAULT_LIMITS, maxFindings: 2, maxTextChars: 50 };
		const out = validateFindings(
			file([
				finding({ text: "x".repeat(10_000) }),
				finding({ line: 4 }),
				finding({ line: 5 }),
				finding({ line: 3, text: "fourth" }),
			]),
			trusted,
			limits,
		);

		expect(out.accepted).toHaveLength(2);
		expect(out.rejected).toBe(2);
		expect(out.accepted[0]?.text.length).toBeLessThanOrEqual(50);
	});

	it("bounds the final text even when escaping makes it longer", () => {
		const limits = { ...DEFAULT_LIMITS, maxTextChars: 50 };
		const out = validateFindings(
			file([
				finding({ text: "<".repeat(50) }),
				finding({ text: "&".repeat(50) }),
			]),
			trusted,
			limits,
		);

		expect(out.accepted).toHaveLength(2);
		for (const accepted of out.accepted) {
			expect(accepted.text.length).toBeLessThanOrEqual(50);
		}
	});

	it("does not cut a surrogate pair in half", () => {
		const limits = { ...DEFAULT_LIMITS, maxTextChars: 5 };
		const out = validateFindings(
			file([finding({ text: "abcd\u{1F600}" })]),
			trusted,
			limits,
		);

		expect(out.accepted[0]?.text).toBe("abcd");
	});

	it("rejects a finding whose text is empty after sanitizing", () => {
		const out = validateFindings(
			file([
				finding({ text: "<!-- ai-review:sha=1 -->" }),
				finding({ text: "\u0000\u2800" }),
				finding({ text: "   " }),
				finding({ text: "kept" }),
			]),
			trusted,
			DEFAULT_LIMITS,
		);

		expect(out.accepted.map((f) => f.text)).toEqual(["kept"]);
		expect(out.rejected).toBe(3);
	});

	it("dedupes by path, line and sanitized text before applying the cap", () => {
		const limits = { ...DEFAULT_LIMITS, maxFindings: 2 };
		const out = validateFindings(
			file([
				finding({ text: "same" }),
				finding({ text: "same" }),
				finding({ text: "same <!-- x -->" }),
				finding({ line: 4, text: "same" }),
				finding({ line: 5, text: "other" }),
			]),
			trusted,
			limits,
		);

		expect(out.accepted.map((f) => [f.line, f.text])).toEqual([
			[3, "same"],
			[4, "same"],
		]);
		expect(out.rejected).toBe(3);
	});

	it("neutralizes a fence the cap would leave unclosed", () => {
		const out = validateFindings(
			file([finding({ text: `\`\`\`\n${"[".repeat(1000)}\n\`\`\`` })]),
			trusted,
			DEFAULT_LIMITS,
		);

		const text = out.accepted[0]?.text ?? "";
		expect(text.length).toBeLessThanOrEqual(DEFAULT_LIMITS.maxTextChars);
		expect(text).not.toMatch(/^[ \t>]*(?:`{3,}|~{3,})/m);
	});

	it("allows a general finding with no anchor", () => {
		const out = validateFindings(
			file([finding({ path: null, line: null })]),
			trusted,
			DEFAULT_LIMITS,
		);

		expect(out.accepted).toHaveLength(1);
	});

	it("rejects a half-anchored finding", () => {
		expect(() =>
			validateFindings(
				file([finding({ path: null }), finding({ line: null })]),
				trusted,
				DEFAULT_LIMITS,
			),
		).toThrow(RunRejectedError);
	});
});

describe("parseFindingsJson", () => {
	it("parses within the byte cap", () => {
		expect(parseFindingsJson('{"a":1}', DEFAULT_LIMITS)).toEqual({ a: 1 });
	});

	it("rejects oversized input before parsing", () => {
		const oversized = JSON.stringify({
			pad: "x".repeat(DEFAULT_LIMITS.maxBytes),
		});

		expect(() => parseFindingsJson(oversized, DEFAULT_LIMITS)).toThrow(
			/size cap/,
		);
	});

	it("rejects malformed json", () => {
		expect(() => parseFindingsJson("{", DEFAULT_LIMITS)).toThrow(
			RunRejectedError,
		);
	});
});

const diagnosticsOf = (action: () => unknown) => {
	try {
		action();
	} catch (error) {
		if (error instanceof RunRejectedError) return error;
		throw error;
	}
	throw new Error("did not throw");
};

describe("RunRejectedError diagnostics", () => {
	it("counts why every finding was rejected without echoing finding text", () => {
		const secret = "SECRET-FINDING-TEXT";
		const error = diagnosticsOf(() =>
			validateFindings(
				file([
					finding({ path: "nope.ts", text: secret }),
					finding({ path: "nope.ts", text: secret }),
					finding({ line: 99, text: secret }),
					finding({ path: null, text: secret }),
					finding({ text: "<!-- x -->" }),
				]),
				trusted,
				DEFAULT_LIMITS,
			),
		);

		expect(error.diagnostics).toEqual({
			reason: "every-finding-rejected",
			counts: {
				offPrPath: 2,
				offDiffLine: 1,
				halfAnchored: 1,
				emptyText: 1,
				duplicate: 0,
				overCap: 0,
			},
		});
		expect(error.message).toContain("offPrPath=2");
		expect(JSON.stringify(error.diagnostics)).not.toContain(secret);
		expect(error.message).not.toContain(secret);
	});

	it("names schema issue paths and codes only", () => {
		const secret = "SECRET-FINDING-TEXT";
		const error = diagnosticsOf(() =>
			validateFindings(
				{ findings: [finding({ severity: secret, line: secret })], run },
				trusted,
				DEFAULT_LIMITS,
			),
		);

		expect(error.diagnostics.reason).toBe("schema");
		expect(error.diagnostics.schemaIssues).toEqual(
			expect.arrayContaining([
				{ path: "findings.0.severity", code: expect.any(String) },
			]),
		);
		expect(JSON.stringify(error.diagnostics)).not.toContain(secret);
		expect(error.message).not.toContain(secret);
	});

	it("labels the byte cap and json failures", () => {
		const big = diagnosticsOf(() =>
			parseFindingsJson(
				JSON.stringify({ pad: "x".repeat(DEFAULT_LIMITS.maxBytes) }),
				DEFAULT_LIMITS,
			),
		);
		const bad = diagnosticsOf(() => parseFindingsJson("{", DEFAULT_LIMITS));

		expect(big.diagnostics.reason).toBe("oversize");
		expect(bad.diagnostics.reason).toBe("not-json");
	});
});

describe("a run in which every agent failed", () => {
	const agent = (skill: string, status: string, attempt = 1) => ({
		skill,
		attempt,
		status,
	});
	const withAgents = (agents: unknown[]) => ({
		findings: [],
		run: { model: "m", agents, usageByModel: {} },
	});

	it("is rejected, not reported as zero findings", () => {
		const error = diagnosticsOf(() =>
			validateFindings(
				withAgents([
					agent("a.md", "error"),
					agent("a.md", "error", 2),
					agent("b.md", "rate_limited"),
					agent("c.md", "skipped"),
				]),
				trusted,
				DEFAULT_LIMITS,
			),
		);

		expect(error.diagnostics.reason).toBe("all-agents-failed");
	});

	it("is accepted when any agent finished", () => {
		const out = validateFindings(
			withAgents([agent("a.md", "error"), agent("a.md", "ok", 2)]),
			trusted,
			DEFAULT_LIMITS,
		);

		expect(out).toEqual({ accepted: [], rejected: 0 });
	});

	it("is accepted when no agents were recorded", () => {
		expect(validateFindings(withAgents([]), trusted, DEFAULT_LIMITS)).toEqual({
			accepted: [],
			rejected: 0,
		});
	});

	it("keeps record keys chosen by the sandbox out of the diagnostics", () => {
		const hostileKeys = ["\nERROR forged-entry @octocat", "SECRET\n\u001b[31m"];
		for (const key of hostileKeys) {
			const error = diagnosticsOf(() =>
				validateFindings(
					{
						findings: [],
						run: {
							model: "m",
							agents: [],
							usageByModel: { [key]: [{ promptTokens: "bad" }] },
						},
					},
					trusted,
					DEFAULT_LIMITS,
				),
			);

			const shown = JSON.stringify(error.diagnostics) + error.message;
			expect(shown).not.toContain("forged-entry");
			expect(shown).not.toContain("SECRET");
			expect(shown).not.toContain("octocat");
			expect(error.diagnostics.schemaIssues).toEqual(
				expect.arrayContaining([
					{
						path: "run.usageByModel.*.0.promptTokens",
						code: expect.any(String),
					},
				]),
			);
		}
	});

	it("keeps a mention assembled after the cap out of accepted text", () => {
		const limits = { ...DEFAULT_LIMITS, maxTextChars: 30 };
		const out = validateFindings(
			file([finding({ text: "```\n~~~@~~~octocat\nabcdefghijklmnop\n```" })]),
			trusted,
			limits,
		);

		expect(out.accepted[0]?.text ?? "").not.toMatch(/@[A-Za-z]/);
	});
});
