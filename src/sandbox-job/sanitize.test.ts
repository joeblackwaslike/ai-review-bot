import { describe, expect, it } from "vitest";
import { sanitizeText } from "./sanitize.js";

const hostile = [
	"@octocat please look",
	"cc @org/team-name and @a",
	"![x](https://evil.test/p.png)",
	"<img src=x onerror=alert(1)>",
	"<script>alert(1)</script>",
	"[click](https://evil.test/login)",
	"[ref][1]\n\n[1]: https://evil.test/x",
	"<https://evil.test/auto>",
	"visit www.evil.test or https://evil.test/a",
	"<!-- ai-review:sha=deadbeef -->",
	'<!-- ai-review:agents={"r":[]} --> tail',
	"<!-- unterminated ai-review:review=9",
];

describe("sanitizeText", () => {
	it("strips mentions images html and non-allowlisted links", () => {
		const out = hostile.map(sanitizeText).join("\n");

		expect(out).not.toMatch(/@[A-Za-z]/);
		expect(out).not.toContain("![");
		expect(out).not.toMatch(/<[A-Za-z/!]/);
		expect(out).not.toContain("evil.test");
		expect(out).not.toMatch(/^\[[^\]]*\]:/m);
	});

	it("strips reserved review markers", () => {
		const out = sanitizeText(
			"x <!-- ai-review:sha=abc --> y <!-- ai-review:review=3 --> z",
		);

		expect(out).not.toContain("<!--");
		expect(out).not.toContain("ai-review:sha");
		expect(out).not.toContain("ai-review:review");
		expect(out).toContain("x");
		expect(out).toContain("z");
	});

	it("drops everything after an unterminated marker", () => {
		expect(sanitizeText("keep <!-- ai-review:sha=1 never closed")).toBe(
			"keep ",
		);
	});

	it("breaks email autolinks", () => {
		expect(sanitizeText("mail a@evil.test")).not.toMatch(/\w@\w/);
	});

	it("removes bidi controls", () => {
		expect(sanitizeText("\u202eevil\u202c")).toBe("evil");
	});

	it("keeps ordinary prose and github links", () => {
		const text = "Use `a[0]` here; see https://github.com/o/r/pull/1 for more.";

		expect(sanitizeText(text)).toBe(text);
	});

	it("keeps only the label of a markdown link", () => {
		expect(sanitizeText("[docs](https://github.com/o/r)")).toBe("docs");
	});

	it("bounds the length of its output", () => {
		expect(sanitizeText("a".repeat(100_000)).length).toBeLessThanOrEqual(2000);
	});
});
