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
		const out = redact(`failed: ${text}\nend`);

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

	it("redacts a quoted value longer than any scan window", () => {
		const value = Array.from({ length: 600 }, (_, i) => `word${i}`).join(" ");

		const out = redact(`failed: password="${value}" end`);

		expect(out).not.toContain("word0");
		expect(out).not.toContain("word300");
		expect(out).not.toContain("word599");
		expect(out).toContain("end");
	});

	it.each([
		['password="unterminated secret words', "secret"],
		["api_key='unterminated secret words", "secret"],
	])("redacts through the end when the quote never closes: %s", (text, word) => {
		expect(redact(text)).not.toContain(word);
	});

	it.each([
		"Authorization: Basic dTpw",
		"Authorization: Bearer abc",
		"Authorization: token 0123456789abcdef0123456789abcdef01234567",
		"authorization=Negotiate YIIabc",
		"Authorization: Custom-Scheme x1",
		'"Authorization": "Bearer abc"',
	])("redacts the whole credential in %s", (text) => {
		const out = redact(`sent ${text}\ndone`);

		for (const leaked of [
			"dTpw",
			"abc",
			"0123456789",
			"YIIabc",
			"x1",
			"rawcredential",
		]) {
			expect(out).not.toContain(leaked);
		}
		expect(out).toContain("[redacted]");
		expect(out).toContain("done");
	});

	it.each([
		["Authorization: Bearer abc def ghi", ["abc", "def", "ghi"]],
		["Authorization: Basic dTpw extra words", ["dTpw", "extra", "words"]],
		['{"Authorization": "Bearer abc def", "x": 1}', ["abc", "def"]],
		["authorization = 'token abc def' tail", ["abc", "def"]],
	])("redacts the whole header value in %s", (text, leaked) => {
		const out = redact(text);

		for (const word of leaked) expect(out).not.toContain(word);
	});

	it("keeps text after the header line and after a closing quote", () => {
		expect(redact("Authorization: Bearer abc def\nnext line")).toContain(
			"next line",
		);
		expect(redact('"Authorization": "Bearer abc", "x": 1')).toContain('"x": 1');
	});

	it("redacts a scheme-less authorization credential", () => {
		expect(redact("Authorization: rawcredential")).not.toContain(
			"rawcredential",
		);
	});

	it("redacts a short bearer token on its own", () => {
		expect(redact("got Bearer abc.def here")).not.toContain("abc");
	});

	it("redacts a real-shaped jwt whose header is longer than 200 characters", () => {
		const header = `eyJ${"h".repeat(300)}`;
		const jwt = `${header}.eyJ${"p".repeat(120)}.${"s".repeat(43)}`;

		const out = redact(`token ${jwt} end`);

		expect(out).not.toContain("hhhhhhhhhh");
		expect(out).not.toContain("pppppppppp");
		expect(out).not.toContain("ssssssssss");
		expect(out).toContain("end");
	});

	it("leaves a long run that is not a jwt alone", () => {
		const run = `eyJ${"a".repeat(500)}`;

		expect(redact(`x ${run} y`)).toContain(run);
	});

	it("redacts an oversized jwt through its last segment", () => {
		const jwt = `eyJhbGciOiJIUzI1NiJ9.${"a".repeat(5000)}.${"b".repeat(3000)}`;

		const out = redact(`token ${jwt} end`);

		expect(out).not.toContain("aaaaaaaaaa");
		expect(out).not.toContain("bbbbbbbbbb");
		expect(out).toContain("end");
	});

	it.each([
		"PRIVATE_KEY=hunter2value",
		"ACCESS_KEY: hunter2value",
		"SECRET_ACCESS_KEY=hunter2value",
		"ssh_private_key = hunter2value",
		"STRIPE_SECRET_KEY=hunter2value",
		"signing-key: hunter2value",
		"db_credential=hunter2value",
		"CREDENTIALS: hunter2value",
		"user_passwd=hunter2value",
		'PRIVATE_KEY="hunter2 value with spaces"',
		"ACCESS_KEY: 'hunter2 value with spaces'",
		'{"private_key": "hunter2 value with spaces"}',
	])("redacts any credential-named pair: %s", (text) => {
		const out = redact(`failed: ${text}\nend`);

		expect(out).not.toContain("hunter2");
		expect(out).toContain("[redacted]");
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
		["a jwt prefix repeated", "eyJ-".repeat(50_000)],
		["the word key repeated", "key".repeat(60_000)],
		[
			"credential names with separators repeated",
			"credential_key-".repeat(12_000),
		],
		["a jwt prefix repeated with dots", "eyJ-.".repeat(40_000)],
		["a jwt header and dot repeated", "eyJabcdefghijkl.".repeat(12_000)],
		["authorization repeated", "authorization: ".repeat(13_000)],
	])("stays fast on hostile input: %s", (_name, text) => {
		const started = performance.now();
		redact(text);

		expect(performance.now() - started).toBeLessThan(1000);
	});
});
