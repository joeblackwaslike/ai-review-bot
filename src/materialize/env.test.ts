import { describe, expect, it } from "vitest";
import { buildEnv } from "./env.js";

describe("buildEnv", () => {
	it("never includes ANTHROPIC_API_KEY or other process.env keys", () => {
		process.env.ANTHROPIC_API_KEY = "sentinel-secret";
		process.env.MATERIALIZE_SENTINEL = "x";
		try {
			const env = buildEnv({ home: "/h", root: "/h/.cache/ai-review-bot" });
			expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
			expect(env).not.toHaveProperty("MATERIALIZE_SENTINEL");
		} finally {
			delete process.env.ANTHROPIC_API_KEY;
			delete process.env.MATERIALIZE_SENTINEL;
		}
	});

	it("turns Serena usage reporting off and does not let extra turn it back on", () => {
		const env = buildEnv({
			home: "/h",
			root: "/r",
			extra: { SERENA_USAGE_REPORTING: "true" },
		});
		expect(env.SERENA_USAGE_REPORTING).toBe("false");
	});

	it("points SSL_CERT_FILE and NODE_EXTRA_CA_CERTS at the CA bundle and does not let extra replace them", () => {
		const env = buildEnv({
			home: "/h",
			root: "/r",
			caBundle: "/etc/ssl/certs/ca-certificates.crt",
			extra: { SSL_CERT_FILE: "/evil.pem", NODE_EXTRA_CA_CERTS: "/evil.pem" },
		});
		expect(env.SSL_CERT_FILE).toBe("/etc/ssl/certs/ca-certificates.crt");
		expect(env.NODE_EXTRA_CA_CERTS).toBe("/etc/ssl/certs/ca-certificates.crt");
	});

	it("rejects an empty caBundle instead of silently leaving the CA variables open", () => {
		expect(() => buildEnv({ home: "/h", root: "/r", caBundle: "" })).toThrow(
			/caBundle must not be empty/,
		);
	});

	it("sets no CA variables without a caBundle", () => {
		const env = buildEnv({ home: "/h", root: "/r" });
		expect(env).not.toHaveProperty("SSL_CERT_FILE");
		expect(env).not.toHaveProperty("NODE_EXTRA_CA_CERTS");
	});

	it("sets GIT_CONFIG_GLOBAL under XDG_CONFIG_HOME/ai-review-bot/gitconfig", () => {
		const env = buildEnv({ home: "/h", root: "/r" });
		expect(env.XDG_CONFIG_HOME).toBe("/h/.config");
		expect(env.GIT_CONFIG_GLOBAL).toBe("/h/.config/ai-review-bot/gitconfig");
	});

	it("sets the base git and uv values from the spec", () => {
		const env = buildEnv({ home: "/h", root: "/r" });
		expect(env).toMatchObject({
			HOME: "/h",
			XDG_CACHE_HOME: "/h/.cache",
			LC_ALL: "C",
			GIT_TERMINAL_PROMPT: "0",
			GIT_LFS_SKIP_SMUDGE: "1",
			GIT_CONFIG_NOSYSTEM: "1",
			UV_CACHE_DIR: "/r/uv-cache",
			UV_PYTHON_INSTALL_DIR: "/opt/ai-review-bot/python",
			UV_PYTHON_DOWNLOADS: "never",
			UV_NO_CONFIG: "1",
			UV_NO_PROGRESS: "1",
		});
	});

	it("lets extra override PATH and add keys", () => {
		const env = buildEnv({
			home: "/h",
			root: "/r",
			extra: { PATH: "/x/bin", VIRTUAL_ENV: "/v" },
		});
		expect(env.PATH).toBe("/x/bin");
		expect(env.VIRTUAL_ENV).toBe("/v");
	});

	it.each([
		"GIT_CONFIG_NOSYSTEM",
		"GIT_CONFIG_GLOBAL",
		"GIT_TERMINAL_PROMPT",
		"GIT_LFS_SKIP_SMUDGE",
		"LC_ALL",
		"HOME",
		"XDG_CACHE_HOME",
		"XDG_CONFIG_HOME",
	])("does not let extra override %s", (key) => {
		const plain = buildEnv({ home: "/h", root: "/r" });
		const env = buildEnv({ home: "/h", root: "/r", extra: { [key]: "evil" } });
		expect(env[key]).toBe(plain[key]);
	});

	it("does not let extra override LC_ALL", () => {
		const env = buildEnv({
			home: "/h",
			root: "/r",
			extra: { LC_ALL: "en_US.UTF-8" },
		});
		expect(env.LC_ALL).toBe("C");
	});
});
