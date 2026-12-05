import { describe, expect, it } from "vitest";
import { redact } from "./redact.js";

describe("redact", () => {
	it.each([
		"https://user:pass@github.com/o/r",
		"https://x-access-token:abc123@github.com/o/r",
		"https://onlytoken@github.com/o/r",
		"ghp_abcdefghijklmnopqrstuvwxyz0123456789",
		"github_pat_abcdefghijklmnopqrstuvwxyz0123456789",
		"sk-ant-api03-abcdefghijklmnopqrstuvwxyz",
		"Authorization: Bearer abcdefghijklmnop",
		"x-api-key: abcdefghijklmnop",
		"password=hunter2hunter2",
		"GITHUB_TOKEN=hunter2value",
		"access_token=hunter2value",
		"client_secret=hunter2value",
		"AWS_SECRET_ACCESS_KEY=hunter2value",
		"https://api.example.com/x?access_token=hunter2value&per_page=1",
		"https://user:p@ss@github.com/o/r",
		"AIzaSyA-abcdefghijklmnopqrstuvwxyz012345",
		"xoxb-1234567890-abcdefghij",
		"eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefghijk",
	])("redacts %s", (text) => {
		const out = redact(`failed: ${text} end`);

		expect(out).toContain("[redacted]");
		for (const secret of [
			"pass@",
			"abc123",
			"onlytoken",
			"ghp_",
			"github_pat_",
			"sk-ant",
			"hunter2",
			"AIzaSy",
			"xoxb",
			"eyJhbGci",
			"abcdefghijklmnop",
		]) {
			expect(out).not.toContain(secret);
		}
		expect(out).toContain("failed:");
		expect(out).toContain("end");
	});

	it("keeps the host of a credential url and leaves plain text alone", () => {
		expect(redact("https://u:p@github.com/o/r")).toBe(
			"https://[redacted]@github.com/o/r",
		);
		expect(redact("ordinary failure at step 3")).toBe(
			"ordinary failure at step 3",
		);
	});

	it("keeps the host after a password that contains an at sign", () => {
		expect(redact("https://user:p@ss@host/x")).toBe(
			"https://[redacted]@host/x",
		);
	});

	it.each([
		["a".repeat(200_000)],
		["a://".repeat(50_000)],
		["token".repeat(40_000)],
		[`https://${"a".repeat(200_000)}`],
		[`${"x".repeat(100_000)}=${"y".repeat(100_000)}`],
	])("stays fast on a hostile input of 200k characters", (text) => {
		const started = performance.now();
		redact(text);

		expect(performance.now() - started).toBeLessThan(100);
	});
});
