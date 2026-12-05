import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
	containsSecret,
	isSensitivePath,
	SENSITIVE_DIRS,
	SENSITIVE_EXTENSIONS,
	SENSITIVE_NAMES,
	withoutSensitive,
} from "./sensitive-paths.js";
import type { BlobReader } from "./types.js";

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
			".envrc",
			".envrc.local",
			".env/production.txt",
			"app/.envrc/x.sh",
			"prod.env.local",
			"app.env.production",
			"a/b.env.staging",
			"x.env.test",
			"x.env.dev",
			".yarnrc",
			".envrc.private",
			"app/.envrc-prod",
			"home/.ssh/id_ecdsa",
			"home/.ssh/id_dsa",
			".pgpass",
			"web/.htpasswd",
			".dockercfg",
			".yarnrc.yml",
			".s3cfg",
			"keys/a.pfx",
			"keys/a.jks",
			"keys/a.keystore",
			"keys/AuthKey.p8",
			"keys/a.ppk",
			"infra/terraform.tfstate.backup",
			"infra/prod.tfvars.json",
			"home/.kube/config",
			"k8s/secrets.yaml",
			"k8s/secrets.yml",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("returns false for env.ts and .env.example", () => {
		for (const p of [
			"src/env.ts",
			"environment.ts",
			".env.example/readme.md",
			"app.env.example",
			"app.env.ts",
			"env.ts",
			".env.example",
			".env.sample",
			".env.template",
			"docs/credentials.md",
			"src/keyboard.ts",
			"aws/credentials.ts",
			"docker/config.json5",
			"kube/config",
			"secrets.md",
			"envrc.md",
			"README.md",
		]) {
			expect(isSensitivePath(p), p).toBe(false);
		}
	});

	it("returns true for backup and editor variants of sensitive files", () => {
		for (const p of [
			".env~",
			".env.bak",
			"a/.env.local.orig",
			".npmrc.old",
			"id_rsa.save",
			"id_rsa~",
			".env.swp",
			"prod.env",
			".env-production",
			".env_local",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("returns true for newly listed credential names", () => {
		for (const p of [
			".dev.vars",
			"id_rsa_deploy",
			"id_ed25519_sk",
			"infra/x.tfstate.1",
			"secring.gpg",
			"keys/private.asc",
			"deploy_key",
			"kubeconfig",
			"admin.conf",
			"_netrc",
			".terraformrc",
			".vault-token",
			".boto",
			".my.cnf",
			"rclone.conf",
			".sentryclirc",
			".streamlit/secrets.toml",
			"secrets.toml",
			"service-account-prod.json",
			"serviceAccountKey.json",
			"client_secret_123.json",
			"application_default_credentials.json",
			"wp-config.php",
			"keystore.properties",
			"vault.kdbx",
			"office.ovpn",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("blocks everything under a credential directory segment", () => {
		for (const p of [
			"home/.ssh/config",
			".aws/config",
			".gnupg/pubring.kbx",
			".kube/cache/x",
			".docker/anything",
			".azure/accessTokens.json",
			".secrets/a.txt",
			"config/secrets/prod.json",
			"secrets/app",
			"secrets/db.xml",
			"a/secrets/prod.conf",
			"secrets/token.sh",
			"secrets/.token",
			"secrets/README",
			"secrets/Makefile",
			".secrets/index.ts",
			".ssh/id_rsa_helpers.ts",
			"home/.config/gcloud/credentials.db",
			"home/.config/gh/hosts.yml",
			".cargo/credentials.toml",
			".gem/credentials",
			".AWS/Credentials",
			".KUBE/config",
			"dir/.env/",
			".ssh.bak/id_rsa",
			".aws~/credentials",
			"a/.kube.old/x",
			"a/secrets.bak/prod.conf",
		]) {
			expect(isSensitivePath(p), p).toBe(true);
		}
	});

	it("keeps lookalike source and doc names readable", () => {
		for (const p of [
			"src/environment.ts",
			"kube/config.ts",
			"secrets.md",
			"secrets.test.ts",
			"id_rsa.pub",
			"src/id_rsa_helpers.ts",
			"docs/id_rsa.md",
			"src/secrets/index.ts",
			"secrets/prod.ts",
			"secrets/loader.tsx",
			"secrets/a.mjs",
			"secrets/A.java",
			"secrets/a.kt",
			"secrets/a.rb",
			"secrets/a.swift",
			"secrets/guide.rst",
			"docs/secrets/README.md",
			"schemas/service-account.schema.json",
			"schemas/client_secret.schema.json",
			"home/.ssh_notes.md",
			".config/other/x",
			".env.local.example",
			".env.d.example",
			".envrc.example",
			"",
			".",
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

describe("containsSecret", () => {
	it("detects key material and provider tokens", () => {
		for (const t of [
			"-----BEGIN RSA PRIVATE KEY-----",
			"-----BEGIN PRIVATE KEY-----",
			"id AKIAABCDEFGHIJKLMNOP",
			`token ghp_${"a".repeat(30)}`,
			"xoxb-1234567890-abcdef",
			`key sk-${"a".repeat(32)}`,
			`ANTHROPIC=sk-ant-api03-${"Ab1_-".repeat(8)}`,
			`OPENAI=sk-proj-${"Ab1_-".repeat(8)}`,
			"-----BEGIN PGP PRIVATE KEY BLOCK-----",
			`github_pat_${"A1_".repeat(10)}`,
			"xoxs-1234567890-abcdef",
			"xoxc-1234567890-abcdef",
			`sk_live_${"a1".repeat(10)}`,
			`GOCSPX-${"Ab1_-".repeat(5)}`,
			"id ASIAABCDEFGHIJKLMNOP",
			`rk_live_${"a1".repeat(10)}`,
			`npm_${"aB3".repeat(12)}`,
			"xapp-1-A0123456789-abcdef",
		]) {
			expect(containsSecret(t), t).toBe(true);
		}
	});

	it("passes ordinary text", () => {
		for (const t of [
			"-----BEGIN PUBLIC KEY-----",
			"const sk = 1; // sk-short",
			"AKIA too short",
			"AKIAIOSFODNN7EXAMPLE",
			`risk-${"a".repeat(25)}`,
			`disk-${"b".repeat(40)}`,
			"task-ManagerConfigurationHandler",
			"GOCSPX-short",
			"xASIAABCDEFGHIJKLMNOP",
			"ASIA too short",
			"rk_live_short",
			`npm_${"a".repeat(35)}`,
			`mynpm_${"a".repeat(36)}`,
			"xapp-abc",
			"task-ManagerConfigurationHandlerFactoryImpl",
			`xghp_${"a".repeat(30)}`,
			"plain text\nline two",
		]) {
			expect(containsSecret(t), t).toBe(false);
		}
	});
});

describe("withoutSensitive", () => {
	it("reads a sensitive path as missing without calling the inner reader", async () => {
		const reads: string[] = [];
		const inner: BlobReader = {
			read: async (_ref, path) => {
				reads.push(path);
				return { kind: "text", text: "x", bytes: 1 };
			},
		};
		const reader = withoutSensitive(inner);
		expect(await reader.read("head", "a/.env")).toEqual({ kind: "missing" });
		expect(await reader.read("base", "src/a.ts")).toMatchObject({
			kind: "text",
		});
		expect(reads).toEqual(["src/a.ts"]);
	});
});

describe("docs/configuration.md", () => {
	it("lists every denylist name, extension and directory", () => {
		const docs = readFileSync("docs/configuration.md", "utf8");
		const missing = [
			...SENSITIVE_NAMES,
			...SENSITIVE_EXTENSIONS.map((e) => `*${e}`),
			...SENSITIVE_DIRS,
		].filter((entry) => !docs.includes(`\`${entry}\``));
		expect(missing).toEqual([]);
	});
});
