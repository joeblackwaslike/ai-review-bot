import { describe, expect, it } from "vitest";
import { readMetadataValue } from "../review-metadata.js";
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

	it.each([
		"```suggestion\nx\n```",
		"```Suggestion\nx\n```",
		"```SUGGESTION:-0+1\nx\n```",
		"~~~suggestion\nx\n~~~",
		"   ```suggestion\nx\n```",
		"> ```suggestion\nx\n> ```",
		"> > ~~~~suggestion\nx\n> > ~~~~",
		"- ```suggestion\n  x\n  ```",
		"1. ```suggestion\n   x\n   ```",
		"\uff40\uff40\uff40suggestion\nx\n\uff40\uff40\uff40",
		"```\u200bsuggestion\nx\n```",
		"``` suggestion\nx\n```",
	])("defangs the suggestion fence in %j", (text) => {
		expect(sanitizeText(text)).not.toMatch(/(?:`{3,}|~{3,})[ \t]*suggestion/i);
	});

	it("keeps an ordinary code fence", () => {
		expect(sanitizeText("```ts\nconst a = 1;\n```")).toContain("```ts");
	});

	it.each([
		"[a]: //evil.test/x.png",
		"> [a]: //evil.test/x.png",
		"> > [a]: https://evil.test/x",
		"- [a]: //evil.test/x.png",
		"1. [a]: //evil.test/x.png",
		"   [a]: //evil.test/x.png",
		"> - [a]: //evil.test/x.png",
		"- > [a]: //evil.test/x.png",
		'[a]: <//evil.test/x.png> "t"',
	])("removes the reference definition in %j", (definition) => {
		const out = sanitizeText(`![a]\n\n[a][a]\n\n${definition}`);

		expect(out).not.toContain("evil.test");
		expect(out).not.toMatch(/\]:/);
	});

	it("cannot form a reference-style image", () => {
		expect(sanitizeText("![a]")).not.toContain("![");
		expect(sanitizeText("![a][b]")).not.toContain("![");
		expect(sanitizeText("![a][]")).not.toContain("![");
	});

	it.each([
		"<!-- ai-review:sha=abc -->",
		"<!-- AI-REVIEW:SHA=abc -->",
		"<!--ai-review:sha=abc-->",
		"<!\u200b-- ai-review:sha=abc -->",
		"<\u200b!-- ai-review:sha=abc -->",
		"\uff1c!-- ai-review:sha=abc --\uff1e",
		"&lt;!-- ai-review:sha=abc --&gt;",
		"&#60;!-- ai-review:sha=abc --&#62;",
		"&#x3c;!-- ai-review:sha=abc --&#x3e;",
		"<!-- ai-review:sha=abc --!>",
		"<!--- ai-review:sha=abc --->",
	])("leaves no readable review marker in %j", (text) => {
		const out = sanitizeText(`${text}\n<!-- ai-review:model=m -->`);

		expect(out).not.toMatch(/<!--/);
		for (const key of ["sha", "model", "review", "reviewer", "agents"]) {
			expect(readMetadataValue(out, key)).toBeUndefined();
		}
	});
});
