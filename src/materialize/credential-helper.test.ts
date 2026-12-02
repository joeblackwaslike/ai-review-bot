import { mkdtemp, readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	type CredentialServer,
	startCredentialServer,
} from "./credential-server.js";
import { runGit } from "./git.js";
import { type LocalBackend, startLocalBackend } from "./local-backend.js";

let base: string;
let backend: LocalBackend | undefined;
let server: CredentialServer | undefined;

beforeEach(async () => {
	base = await mkdtemp("/tmp/cred-e2e-");
});

afterEach(async () => {
	await server?.close();
	await backend?.stop();
	server = undefined;
	backend = undefined;
	await rm(base, { recursive: true, force: true });
});

const fill = async (env: Record<string, string>, path: string) =>
	runGit(["credential", "fill"], {
		env,
		input: Buffer.from(`protocol=https\nhost=github.com\npath=${path}\n\n`),
	});

describe("git credential helper", () => {
	it("lets real git get a token for its repository and no credentials for another", async () => {
		backend = await startLocalBackend({
			root: join(base, "root"),
			home: join(base, "home"),
			gitCredentials: true,
		});
		server = await startCredentialServer({
			socketPath: backend.credentialSocket ?? "",
			owner: "owner",
			repo: "repo",
			mintToken: async () => ({
				token: "ghs_secret",
				expiresAtMs: Date.now() + 3_600_000,
			}),
		});

		const granted = await fill(backend.env, "owner/repo.git");
		expect(granted.stdout.toString()).toContain("password=ghs_secret");
		expect(granted.stdout.toString()).toContain("username=x-access-token");
		await expect(fill(backend.env, "owner/other.git")).rejects.toThrow();
	});

	it("keeps the token out of the gitconfig and the helper script", async () => {
		backend = await startLocalBackend({
			root: join(base, "root"),
			home: join(base, "home"),
			gitCredentials: true,
		});
		const gitconfig = backend.env.GIT_CONFIG_GLOBAL ?? "";
		const config = await readFile(gitconfig, "utf8");
		const script = await readFile(
			join(dirname(gitconfig), "git-credential-helper.mjs"),
			"utf8",
		);
		expect(config).toContain('[credential "https://github.com"]');
		expect(config).toContain("useHttpPath = true");
		expect(config).not.toMatch(/ghs_|password|token/i);
		expect(script).not.toMatch(/ghs_|token/i);
	});

	it("configures no helper and no socket when credentials are not asked for", async () => {
		backend = await startLocalBackend({
			root: join(base, "root"),
			home: join(base, "home"),
		});
		expect(backend.credentialSocket).toBeNull();
		const config = await readFile(backend.env.GIT_CONFIG_GLOBAL ?? "", "utf8");
		expect(config).not.toContain("github.com");
	});
});
