import { describe, expect, it } from "vitest";
import { readMetadataValue } from "../review-metadata.js";
import { sanitizeText, unfenceUnclosed } from "./sanitize.js";

const withoutEscapes = (text: string): string => text.replace(/\\[\\[\]]/g, "");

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
		expect(
			sanitizeText(
				"Use `a[0]` here; see https://github.com/o/r/pull/1 for more.",
			),
		).toBe("Use `a\\[0\\]` here; see https://github.com/o/r/pull/1 for more.");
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

	it.each([
		"[a\\]](//evil.com/x)",
		"[`]`](//evil.com/x)",
		"[[[x]]](//evil.com)",
		"[[x](//evil.com)](v)",
		"[click][a\\]b]\n\n[a\\]b]: //evil.com",
		"[a\nb]: //evil.com",
		"[a][b]\n\n[b]: //evil.com",
		"[a\\\\]](//evil.com)",
	])("leaves no unescaped bracket to build a link from %j", (text) => {
		const out = sanitizeText(text);

		expect(withoutEscapes(out)).not.toMatch(/[[\]]/);
	});

	it("escapes brackets in ordinary text instead of dropping them", () => {
		expect(sanitizeText("Use a[0] here")).toBe("Use a\\[0\\] here");
	});

	it.each([
		["GH-123", /GH-\d/i],
		["gh-9", /GH-\d/i],
		["fixes #123", /#\d/],
		["org/repo#45", /#\d/],
		["&amp;#60;", /#\d/],
		["see deadbeef", /[0-9a-f]{7}/i],
		["a".repeat(40), /[0-9a-f]{7}/i],
		["commit 0123456789abcdef0123456789abcdef01234567 broke", /[0-9a-f]{7}/i],
	])("defangs the autolink in %j", (text, pattern) => {
		expect(sanitizeText(text)).not.toMatch(pattern);
	});

	it("removes control characters and invisible lookalikes but keeps newlines", () => {
		const out = sanitizeText("a\u0000b\u0007c\u001b[31md\u3164e\u2800f\tg\nh");

		expect(out).toBe("abc\\[31mdef\tg\nh");
	});

	it.each([
		"```ts\ncode",
		"~~~\ncode",
		"````\ncode\n```",
		"> ```\ncode",
		"- ```\n  code",
	])("neutralizes the unclosed fence in %j", (text) => {
		expect(sanitizeText(text)).not.toMatch(/^[ \t>-]*(?:`{3,}|~{3,})/m);
	});

	it("keeps a closed fence and a fence-like line inside one", () => {
		const text = "```ts\nconst a = 1;\n```\nafter";

		expect(sanitizeText(text)).toContain("```ts\nconst a = 1;\n```");
		expect(unfenceUnclosed("```\n~~~\nx\n```")).toBe("```\n~~~\nx\n```");
	});

	it("unfenceUnclosed is idempotent", () => {
		const once = unfenceUnclosed("```\nx");

		expect(unfenceUnclosed(once)).toBe(once);
	});

	it("removes lone surrogates and keeps valid pairs", () => {
		expect(sanitizeText("a\ud800b\udc00c\u{1F600}")).toBe("abc\u{1F600}");
	});

	it.each([
		"intro\n[```](x)suggestion\nreplacement\n```",
		"intro\n[~~~](x)suggestion\nreplacement\n~~~",
		"intro\n![](x)```suggestion\nreplacement\n```",
		"note\n~~~```suggestion\nreplacement\n```",
	])("leaves no suggestion fence after any step in %j", (text) => {
		expect(sanitizeText(text)).not.toMatch(
			/^[ \t>]*(?:[-*+]\s+)?(?:`{3,}|~{3,})[ \t]*suggestion/im,
		);
	});

	it("unfenceUnclosed cannot reassemble a suggestion fence", () => {
		const out = unfenceUnclosed("note\n~~~```suggestion\nreplacement\n```");

		expect(out).not.toMatch(/^[ \t>]*(?:`{3,}|~{3,})[ \t]*suggestion/im);
	});

	it.each([
		["~~~@~~~octocat", /@[A-Za-z]/],
		["> ```@octocat\nbody", /@[A-Za-z]/],
		["```\n@```\noctocat", /@[A-Za-z]/],
		["~~~#~~~123", /#\d/],
		["~~~GH~~~-12", /GH-\d/i],
		["~~~dead~~~beef0", /[0-9a-f]{7}/i],
		["- ```ts\n  fixes #12 and @bob", /@[A-Za-z]|#\d/],
		["\\~~~[x](//evil.test)", /(?<!\\)\[/],
	])("the structural rewrites cannot assemble a defanged construct from %j", (text, pattern) => {
		expect(withoutEscapes(sanitizeText(text))).not.toMatch(pattern);
	});
});
