import { describe, expect, it } from "vitest";
import { isSensitivePath } from "./sensitive-paths.js";

describe("isSensitivePath", () => {
	it("returns true for .env and .env.local", () => {
		for (const p of [
			".env",
			".env.local",
			".env.production",
			"apps/web/.env",
			"apps/web/.ENV.Local",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("returns true for private keys and .npmrc and .git-credentials", () => {
		for (const p of [
			"certs/server.pem",
			"id_rsa",
			"home/.ssh/id_ed25519",
			"tls/site.KEY",
			"store.p12",
			".npmrc",
			"pkg/.pypirc",
			".netrc",
			".git-credentials",
			".aws/credentials",
			"home/.docker/config.json",
			"secrets.json",
			"config/credentials.json",
			"infra/prod.tfvars",
			"infra/terraform.tfstate",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("returns false for env.ts and .env.example", () => {
		for (const p of [
			"src/env.ts",
			"env.ts",
			".env.example",
			".env.sample",
			".env.template",
			"docs/credentials.md",
			"src/keyboard.ts",
			"aws/credentials.ts",
			"docker/config.json5",
			"README.md",
		]) {
			expect(isSensitivePath(p), p).toBe(false);
		}
	});

	it("treats traversal and absolute paths as sensitive", () => {
		for (const p of [
			"../etc/passwd",
			"a/../../x",
			"/etc/passwd",
			"a\\..\\.env",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("normalizes dot segments and repeated slashes", () => {
		expect(isSensitivePath("./a//.env")).toBe(true);
		expect(isSensitivePath("a/./b/id_rsa")).toBe(true);
	});
});
