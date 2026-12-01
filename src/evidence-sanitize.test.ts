import { describe, expect, it } from "vitest";
import {
	neutralizeEvidenceMarkup as clean,
	MAX_EVIDENCE_INPUT,
	rewriteMarkdown,
} from "./evidence-sanitize.js";

describe("neutralizeEvidenceMarkup", () => {
	it("removes a markdown image", () => {
		expect(clean("a ![x](https://evil.example/p.png) b")).toBe(
			"a (image removed) b",
		);
	});

	it("keeps only the text of a link to another host", () => {
		expect(clean("see [docs](https://evil.example/x)")).toBe("see docs");
	});

	it("keeps only the text of a github.com link", () => {
		expect(clean("see [pr](https://github.com/o/r/pull/1)")).toBe("see pr");
	});

	it("removes an image whose alt text holds brackets and whose url is protocol-relative", () => {
		expect(clean("![a [b] c](//evil.example/p.png)")).toBe("(image removed)");
	});

	it("removes an image nested in a link to a protocol-relative url", () => {
		expect(clean("[![x](u)](//evil.example/x)")).toBe("(image removed)");
	});

	it("removes an image nested in a link to an ftp url", () => {
		expect(clean("[![x](u)](ftp://evil.example/x)")).toBe("(image removed)");
	});

	it("replaces a bare non-github url", () => {
		expect(clean("go https://evil.example/x now")).toBe(
			"go (link removed) now",
		);
	});

	it("replaces an uppercase scheme", () => {
		expect(clean("HTTP://EVIL.example/x")).toBe("(link removed)");
	});

	it.each([
		["www.evil.example/x"],
		["ftp://evil.example/x"],
		["mailto:a@evil.example"],
		["xmpp:a@evil.example"],
		["https://github.com@evil.example/x"],
		["https://github.com.evil.example/x"],
	])("replaces %s", (url) => {
		expect(clean(`see ${url} end`)).toBe("see (link removed) end");
	});

	it("keeps a github.com url as plain text", () => {
		expect(clean("see https://github.com/o/r/pull/1")).toBe(
			"see https://github.com/o/r/pull/1",
		);
	});

	it("leaves a reference-style image for the caller's bracket escape and removes the url", () => {
		expect(clean("![x][1] [1]: https://evil.example/p.png")).toBe(
			"![x][1] [1]: (link removed)",
		);
	});

	it("escapes raw HTML", () => {
		expect(clean('<img src="x">')).toBe('&lt;img src="x">');
	});

	it("escapes ampersands so a numeric entity cannot decode to a mention", () => {
		expect(clean("ping &#64;team &amp; &lt;b>")).toBe(
			"ping &amp;#64;team &amp;amp; &amp;lt;b>",
		);
	});

	it("escapes the ampersand before the angle bracket", () => {
		expect(clean("<a & b")).toBe("&lt;a &amp; b");
	});

	it("removes an image whose destination holds balanced parentheses", () => {
		expect(clean("![x](//evil.example/a(b).png) end")).toBe(
			"(image removed) end",
		);
	});

	it("cuts evidence longer than the bound before sanitizing", () => {
		const out = clean(
			`${"a".repeat(MAX_EVIDENCE_INPUT)}https://evil.example/x`,
		);
		expect(out).toBe("a".repeat(MAX_EVIDENCE_INPUT));
	});

	it("does not split a surrogate pair at the bound", () => {
		const out = clean(`${"a".repeat(MAX_EVIDENCE_INPUT - 1)}😀tail`);
		expect(out).toBe("a".repeat(MAX_EVIDENCE_INPUT - 1));
	});

	it.each([
		["open brackets", "[".repeat(100_000)],
		["image openers", "![".repeat(50_000)],
		["labels without a close", `${"[a".repeat(50_000)}](`],
		["destinations without a close", "[a](".repeat(25_000)],
	])("scans %s at 100,000 characters in linear time", (_name, input) => {
		const started = performance.now();
		rewriteMarkdown(input, true, () => "");
		rewriteMarkdown(input, false, (label) => label);
		expect(performance.now() - started).toBeLessThan(250);
	});

	it("handles pathological input through the public function", () => {
		expect(() => clean("[".repeat(100_000))).not.toThrow();
	});
});

describe("neutralizeEvidenceMarkup issue references and format characters", () => {
	it("breaks a bare issue reference with a zero-width space", () => {
		expect(clean("see #123 now")).toBe("see #\u200b123 now");
	});

	it("breaks a cross-repo issue reference", () => {
		expect(clean("see owner/repo#5")).toBe("see owner/repo#\u200b5");
	});

	it("leaves a hash not followed by a digit alone", () => {
		expect(clean("C# and #foo")).toBe("C# and #foo");
	});

	it("strips bidi overrides and other format characters", () => {
		expect(clean("a\u202eb\u200dc\u2066d\ufeffe")).toBe("abcde");
	});

	it("does not let a hidden format character smuggle a bare url past removal", () => {
		expect(clean("see ht\u200btps://evil.example/x")).toBe(
			"see (link removed)",
		);
		expect(clean("see www\u200b.evil.com")).toBe("see (link removed)");
	});

	it("does not let a hidden format character split a markdown link", () => {
		expect(clean("[x]\u200b(https://evil.example/x)")).toBe("x");
	});

	it("removes a github.com url that carries credentials", () => {
		expect(clean("see https://tok:x@github.com/o/r")).toBe(
			"see (link removed)",
		);
		expect(clean("see https://secret@github.com/o/r")).toBe(
			"see (link removed)",
		);
	});
});
