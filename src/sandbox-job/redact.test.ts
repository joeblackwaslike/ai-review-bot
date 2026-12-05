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

	it("masks an authorization value that spans an escaped line break", () => {
		expect(
			redact('Authorization: "Bearer first\\\nsecret-tail" end'),
		).not.toContain("secret-tail");
	});

	it("keeps the next line after a header, and masks the rest of an authorization line", () => {
		expect(redact("Authorization: Bearer abc def\nnext line")).toContain(
			"next line",
		);
		expect(redact('"Authorization": "Bearer abc", "x": 1')).toBe(
			'"Authorization": [redacted]',
		);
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

	it.each([
		['password="a\\"b secret-tail" end', "secret-tail"],
		["password='a\\'b secret-tail' end", "secret-tail"],
		[
			'{"error":"bad {\\"password\\": \\"p\\\\\\"q secret-tail\\"}"}',
			"secret-tail",
		],
		['Authorization: "Bearer a\\"b secret-tail" end', "secret-tail"],
		['api_key="ends with backslash\\\\" end', "backslash"],
	])("redacts through an escaped quote in %s", (text, leaked) => {
		const out = redact(text);

		expect(out).not.toContain(leaked);
		expect(out).not.toContain("b secret");
	});

	it.each([
		["Cookie: session=abcd1234", "abcd1234"],
		["Set-Cookie: sid=abcd1234; Path=/", "abcd1234"],
		["pwd=hunter2value", "hunter2value"],
		["passphrase=hunter2value", "hunter2value"],
		["PASSPHRASE: hunter2value", "hunter2value"],
		["password\uff1dhunter2value", "hunter2value"],
		["password\uff1ahunter2value", "hunter2value"],
		["api_key\uff1d hunter2value", "hunter2value"],
		["AWS id AKIAIOSFODNN7EXAMPLE here", "AKIAIOSFODNN7EXAMPLE"],
		["npm_abcdefghijklmnopqrstuvwxyz0123456789", "abcdefghijklmnop"],
		["glpat-abcdefghijklmnopqrstuvwx", "abcdefghijklmnop"],
		["sk_live_abcdefghijklmnop1234", "abcdefghijklmnop"],
		["sk_test_abcdefghijklmnop1234", "abcdefghijklmnop"],
		[
			"-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA\nmoreBase64Lines\n-----END RSA PRIVATE KEY-----\nafter",
			"MIIEowIBAAKCAQEA",
		],
		[
			"-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBg unterminated",
			"MIIEvQIBADANBg",
		],
	])("redacts the credential shape in %s", (text, leaked) => {
		const out = redact(text);

		expect(out).not.toContain(leaked);
		expect(out).toContain("[redacted]");
	});

	it.each([
		["Cookie: a=1; b=2; session=sss", ["a=1", "b=2", "sss"]],
		["Set-Cookie: sid=abcd; Path=/; HttpOnly", ["abcd"]],
		["cookie=a=1; b=2; token=zzz", ["a=1", "b=2", "zzz"]],
		['{"cookie": "a=1; b=2; session=sss"}', ["a=1", "b=2", "sss"]],
	])("redacts every cookie on the line in %s", (text, leaked) => {
		const out = redact(`${text}\nnext line`);

		for (const word of leaked) expect(out).not.toContain(word);
		expect(out).toContain("next line");
	});

	it.each([
		String.raw`password=\\\"abc def-tail\\\" end`,
		String.raw`password=\\\\\"abc def-tail\\\\\" end`,
		String.raw`password=\"abc def-tail\" end`,
		String.raw`{\\\"token\\\": \\\"abc def-tail\\\"}`,
	])("redacts a value quoted at any escape depth in %s", (text) => {
		const out = redact(text);

		expect(out).not.toContain("abc");
		expect(out).not.toContain("def-tail");
	});

	it("keeps the whole output of an escaped-quote value exact", () => {
		expect(redact('api_key="ends with backslash\\\\" end')).toBe(
			"api_key=[redacted] end",
		);
	});

	it.each([
		["a compatibility colon U+FE55", "password\ufe55hunter2value"],
		["a ratio sign U+2236", "password\u2236hunter2value"],
		[
			"a zero-width space before the separator",
			"pass\u200bword\u200b=hunter2value",
		],
		["a word joiner", "password\u2060=hunter2value"],
		["a byte order mark inside the name", "pass\ufeffword=hunter2value"],
		["a soft hyphen before the separator", "password\u00ad=hunter2value"],
		["a soft hyphen inside the name", "pass\u00adword=hunter2value"],
		["a left-to-right mark", "password\u200e=hunter2value"],
		["a bidi override", "password\u202e=hunter2value"],
		["an invisible times sign", "pass\u2062word=hunter2value"],
		["a variation selector", "password\ufe0f=hunter2value"],
		["a tag character", "password\u{E0020}=hunter2value"],
		["a combining grapheme joiner", "pass\u034fword=hunter2value"],
		["a mongolian vowel separator", "pass\u180eword=hunter2value"],
		["a fullwidth key name", "ｐａｓｓｗｏｒｄ=hunter2value"],
	])("redacts through %s", (_name, text) => {
		expect(redact(text)).not.toContain("hunter2");
	});

	it.each([
		[33, "cookie"],
		[40, "cookie"],
		[64, "cookie"],
		[40, "Set-Cookie"],
	])("redacts a cookie header whose name has %i trailing characters (%s)", (extra, name) => {
		const out = redact(`${name}${"a".repeat(extra)}=hunter2value; b=2`);

		expect(out).not.toContain("hunter2value");
		expect(out).not.toContain("b=2");
	});

	it("scans at most the cap even when normalization expands the input many times over", () => {
		const started = performance.now();
		const out = redact("\ufdfa".repeat(20_000_000));

		expect(performance.now() - started).toBeLessThan(1000);
		expect(out.length).toBeLessThanOrEqual(20_000);
	});

	it.each([
		'password="abc\uff02 secret-tail"',
		"password='abc\uff07 secret-tail'",
		'api_key="x\uff02y z secret-tail" end',
	])("masks the whole quoted value when normalization would move its boundary: %s", (text) => {
		const out = redact(text);

		expect(out).not.toContain("secret-tail");
		expect(out).toContain("[redacted]");
	});

	it.each([
		["a generic name", "PRIVATE_KEY"],
		["a cookie name", "cookie"],
		["a token name", "github-token"],
	])("redacts %s followed by a very long suffix", (_name, base) => {
		for (const length of [65, 200, 5000]) {
			const out = redact(`${base}${"a".repeat(length)}=hunter2value; b=2`);

			expect(out).not.toContain("hunter2value");
		}
	});

	it("redacts a long name written with a colon and quotes", () => {
		const out = redact(`{"secret_${"x".repeat(4000)}_key": "hunter2 value"}`);

		expect(out).not.toContain("hunter2");
	});

	it("does not redact a pair whose name carries no credential word", () => {
		expect(redact(`${"a".repeat(5000)}=visible`)).toContain("=visible");
	});

	it.each([
		['password="first\\\nsecret-tail" end', "secret-tail"],
		['password="first\\\r\nsecret-tail" end', "secret-tail"],
		["password='first\\\nsecret-tail' end", "secret-tail"],
	])("keeps a quoted value open across an escaped line break in %j", (text, leaked) => {
		const out = redact(text);

		expect(out).not.toContain(leaked);
		expect(out).toContain("end");
	});

	it.each([
		"Authorization: [redacted] hunter2value",
		'Authorization: "[redacted]" hunter2value',
		"password=[redacted] hunter2value",
		'password="[redacted]" hunter2value',
		"api_key: [redacted] hunter2value",
		"cookie: [redacted]; session=hunter2value",
		"\uff30assword=[redacted] hunter2value",
	])("does not trust a marker written by the input: %s", (text) => {
		expect(redact(text)).not.toContain("hunter2value");
	});

	it("keeps already masked output stable when masked again", () => {
		for (const text of [
			"Authorization: [redacted]",
			"password=[redacted]",
			'{"api_key": [redacted]}',
			"Authorization: Bearer abc",
			"password=hunter2value",
		]) {
			const once = redact(text);

			expect(redact(once)).toBe(once);
		}
	});

	it("does not let the input forge the internal mask", () => {
		const out = redact("Authorization: \ue000redacted\ue001 hunter2value");

		expect(out).not.toContain("hunter2value");
		expect(out).not.toMatch(/[\ue000\ue001]/);
	});

	it.each([
		[String.raw`{"\u0070assword":"hunter2value"}`],
		[String.raw`{"passw\u006frd":"hunter2value"}`],
		[String.raw`{"\u0061pi_key":"hunter2value"}`],
		[String.raw`{"pass\x77ord":"hunter2value"}`],
		[String.raw`{\\"pass\\u0077ord\\":\\"hunter2value\\"}`],
		[String.raw`\u0070\u0061ssword=hunter2value`],
		[String.raw`password\u003dhunter2value`],
		[String.raw`password\u003a hunter2value`],
		[String.raw`{"password":"a\u0022 hunter2value"}`],
		[String.raw`{"SECRET\u005fKEY":"hunter2value"}`],
	])("decodes escaped names before redacting: %s", (text) => {
		expect(redact(text)).not.toContain("hunter2value");
	});

	it.each([
		[String.raw`password=first\u0020hunter2value`],
		[String.raw`password=first\xA0hunter2value`],
		[String.raw`password=first\u00a0hunter2value`],
		[String.raw`password=first\u2003hunter2value`],
		[String.raw`password=first\u0009hunter2value`],
		[String.raw`api_key=a\u0020hunter2value`],
		[String.raw`api_key=a\x20hunter2value`],
		[String.raw`Cookie: a=1\u0020hunter2value`],
	])("does not let decoding split an already masked value: %s", (text) => {
		expect(redact(text)).not.toContain("hunter2value");
	});

	it.each([
		["a fullwidth backslash", '{"\uff3cu0070assword":"hunter2value"}'],
		["a fullwidth u", '{"\\\uff55' + '0070assword":"hunter2value"}'],
		["a fullwidth x", '{"\\\uff58' + '70assword":"hunter2value"}'],
		["a fullwidth backslash and x", '{"\uff3c\uff5870assword":"hunter2value"}'],
		[
			"a decode that yields a fullwidth separator",
			String.raw`password\uff1dhunter2value`,
		],
		[
			"a decode that yields a fullwidth colon",
			String.raw`password\uff1a hunter2value`,
		],
		[
			"a decode that yields a fullwidth name letter",
			String.raw`\uff50assword=hunter2value`,
		],
	])("normalizes before decoding and again after: %s", (_name, text) => {
		expect(redact(text)).not.toContain("hunter2value");
	});

	it("does not decode a fullwidth escape into the private mask", () => {
		const out = redact(
			"Authorization: \uff3cue000redacted\uff3cue001 hunter2value",
		);

		expect(out).not.toContain("hunter2value");
		expect(out).not.toMatch(/[\ue000\ue001]/);
	});

	it("does not decode an escape into the private mask", () => {
		const out = redact(
			String.raw`Authorization: \ue000redacted\ue001 hunter2value`,
		);

		expect(out).not.toContain("hunter2value");
		expect(out).not.toMatch(/[\ue000\ue001]/);
	});

	it("leaves a malformed escape alone", () => {
		expect(redact(String.raw`note \u00zz and \x4`)).toBe(
			String.raw`note \u00zz and \x4`,
		);
	});

	it("caps the second pass at the scan limit", () => {
		const text = "pwd:1,".repeat(166_000);
		const started = performance.now();
		const out = redact(text);

		expect(performance.now() - started).toBeLessThan(1000);
		expect(out.length).toBeLessThanOrEqual(20_000);
	});

	it("never lets normalization push the output past the cutoff", () => {
		const out = redact("\ufdfa".repeat(200_000));

		expect(out.length).toBeLessThanOrEqual(20_000);
	});

	it.each([
		"-----BEGIN PGP PRIVATE KEY BLOCK-----\nmQENBFabcdefghij\n-----END PGP PRIVATE KEY BLOCK-----",
		"-----BEGIN PGP PRIVATE KEY BLOCK-----\nmQENBFabcdefghij unterminated",
	])("redacts a pgp private key block: %s", (text) => {
		expect(redact(text)).not.toContain("mQENBF");
	});

	it.each([
		["AKIAIOSFODNN7EXAMPLE_x", "AKIAIOSFODNN7EXAMPLE"],
		["ASIAIOSFODNN7EXAMPLE", "ASIAIOSFODNN7EXAMPLE"],
		["id=ASIAIOSFODNN7EXAMPLE;", "ASIAIOSFODNN7EXAMPLE"],
	])("redacts the aws key id in %s", (text, leaked) => {
		expect(redact(text)).not.toContain(leaked);
	});

	it("leaves an uppercase run that is too long to be a key id", () => {
		const run = "AKIAIOSFODNN7EXAMPLEABC";

		expect(redact(`x ${run} y`)).toContain(run);
	});

	it("keeps text after a complete private key block", () => {
		const out = redact(
			"-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nafter",
		);

		expect(out).toContain("after");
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
		[
			"an unterminated key block header repeated",
			"-----BEGIN PRIVATE KEY-----".repeat(50_000),
		],
		[
			"a key block header with no key word repeated",
			"-----BEGIN ".repeat(90_000),
		],
		["an aws key prefix repeated", "AKIA".repeat(200_000)],
		["an npm prefix repeated", "npm_".repeat(250_000)],
		["a quote and backslash run", 'password="'.concat("\\".repeat(500_000))],
		[
			"escaped quotes inside a value",
			'password="'.concat('\\"'.repeat(300_000)),
		],
		["cookie names repeated", "cookie=".repeat(140_000)],
		["a key word and a backslash run", `key${"\\".repeat(400_000)}`],
		["a deep escaped-quote value", `password=${'\\\\"'.repeat(200_000)}`],
		[
			"a pgp header repeated",
			"-----BEGIN PGP PRIVATE KEY BLOCK-----".repeat(30_000),
		],
		["a normalization-expanding character repeated", "\ufdfa".repeat(500_000)],
		["zero-width characters repeated", "\u200b".repeat(900_000)],
		["a unicode escape prefix repeated", "\\u00".repeat(250_000)],
		["fullwidth escapes repeated", "\uff3cu0061".repeat(160_000)],
		["fullwidth backslash runs", "\uff3c".repeat(1_000_000)],
		["fullwidth hex escapes repeated", "\uff3c\uff586".repeat(250_000)],
		["valid unicode escapes repeated", "\\u0061".repeat(166_000)],
		["hex escapes repeated", "\\x6".repeat(250_000)],
		["a long backslash run", "\\".repeat(1_000_000)],
		["a long backslash run then u", `${"\\".repeat(999_990)}u0061`],
		["already masked markers repeated", "password=[redacted] ".repeat(50_000)],
		["a million name characters with no separator", "a".repeat(1_000_000)],
		["a long name ending in a keyword", `${"a_".repeat(500_000)}key`],
		["a keyword name repeated with separators", "a_key=".repeat(160_000)],
		["underscore keyword names repeated", "a_key ".repeat(160_000)],
		["a long run of hyphens and words", "token-".repeat(160_000)],
		[
			"escaped line breaks in an open quote",
			`password="${"\\\n".repeat(400_000)}`,
		],
		["soft hyphens repeated", "\u00ad".repeat(1_000_000)],
		["bidi overrides repeated", "\u202e".repeat(1_000_000)],
		["variation selectors repeated", "\ufe0f".repeat(1_000_000)],
		["tag characters repeated", "\u{E0020}".repeat(500_000)],
		["a name split by soft hyphens", "pass\u00adword".repeat(80_000)],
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
