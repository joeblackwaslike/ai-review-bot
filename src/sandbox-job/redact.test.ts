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
		'password="correct horse battery staple"',
		"password='correct horse battery staple'",
		'{"api_key": "correct horse battery staple", "x": 1}',
		'GITHUB_TOKEN = "correct horse battery staple"',
	])("redacts a quoted value through the closing quote in %s", (text) => {
		const out = redact(`failed: ${text} end`);

		for (const word of ["correct", "horse", "battery", "staple"]) {
			expect(out).not.toContain(word);
		}
		expect(out).toContain("end");
	});

	it("redacts credentials before cutting the text", () => {
		const nearEdge = `${" ".repeat(19_983)}https://u:hunter2@host/x`;
		const padded = "https://u:hunter2@host/x".padStart(20_000, " ");

		for (const text of [nearEdge, padded]) {
			const out = redact(text);
			expect(out).not.toContain("hunter2");
			expect(out.length).toBeLessThanOrEqual(20_000);
		}
	});

	it("never lets a credential straddle the cutoff", () => {
		const out = redact(`${"a ".repeat(9_995)}https://u:hunter2@host/x`);

		expect(out).not.toContain("hunter");
	});

	it.each([
		["one repeated letter", "a".repeat(200_000)],
		["a scheme separator repeated", "a://".repeat(50_000)],
		["the word token repeated", "token".repeat(40_000)],
		["a scheme followed by one long host", `https://${"a".repeat(200_000)}`],
		[
			"a long key and a long value",
			`${"x".repeat(100_000)}=${"y".repeat(100_000)}`,
		],
		["an unclosed quote after every key", 'password="'.repeat(20_000)],
	])("stays fast on hostile input: %s", (_name, text) => {
		const started = performance.now();
		redact(text);

		expect(performance.now() - started).toBeLessThan(100);
	});
});
