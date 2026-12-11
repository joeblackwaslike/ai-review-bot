import { describe, expect, it } from "vitest";
import { safePath } from "./safe-text.js";

describe("safePath", () => {
	it("leaves letters, digits, underscore, dot, slash and dash alone", () => {
		expect(safePath("services/api_v2/REVIEW-1.md")).toBe(
			"services/api_v2/REVIEW-1.md",
		);
	});

	it("percent-encodes non-ASCII characters as UTF-8 bytes", () => {
		expect(safePath("日本語/REVIEW.md")).toBe(
			"%E6%97%A5%E6%9C%AC%E8%AA%9E/REVIEW.md",
		);
		expect(safePath("docs/日本語")).toBe("docs/%E6%97%A5%E6%9C%AC%E8%AA%9E");
	});

	it("keeps a directory with a space scoped", () => {
		expect(safePath("my docs")).toBe("my%20docs");
	});

	it("encodes newlines, hashes and the percent sign", () => {
		expect(safePath("a\n## X")).toBe("a%0A%23%23%20X");
		expect(safePath("50%")).toBe("50%25");
	});
});
