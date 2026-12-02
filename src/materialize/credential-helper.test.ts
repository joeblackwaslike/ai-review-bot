import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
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

const fill = (env: Record<string, string>, path: string) =>
	runGit(["credential", "fill"], {
		env: { ...env, GIT_TERMINAL_PROMPT: "0" },
		input: Buffer.from(`protocol=https\nhost=github.com\npath=${path}\n\n`),
	});

const serve = (b: LocalBackend, token = "ghs_secret") =>
	startCredentialServer({
		socketPath: b.credentialSocket ?? "",
		nonce: b.credentialNonce ?? "",
		owner: "owner",
		repo: "repo",
		mintToken: async () => ({ token, expiresAtMs: Date.now() + 3_600_000 }),
	});

const start = (home = join(base, "home"), gitCredentials = true) =>
	startLocalBackend({ root: join(base, "root"), home, gitCredentials });

describe("git credential helper", () => {
	it("lets real git get a token for its repository and none for another", async () => {
		backend = await start();
		server = await serve(backend);

		const granted = await fill(backend.gitEnv, "owner/repo.git");
		expect(granted.stdout.toString()).toContain("password=ghs_secret");
		expect(granted.stdout.toString()).toContain("username=x-access-token");

		const refused = await fill(backend.gitEnv, "owner/other.git").catch(
			(err: Error) => err,
		);
		expect(refused).toBeInstanceOf(Error);
		expect(String(refused)).toMatch(
			/terminal prompts disabled|could not read/i,
		);
	});

	it("keeps the helper out of the env every other child inherits", async () => {
		backend = await start();
		server = await serve(backend);

		expect(backend.gitEnv.GIT_CONFIG_GLOBAL).not.toBe(
			backend.env.GIT_CONFIG_GLOBAL,
		);
		const plain = await readFile(backend.env.GIT_CONFIG_GLOBAL ?? "", "utf8");
		expect(plain).not.toContain('helper = "');
		expect(plain).not.toContain("git-credential");
		await expect(fill(backend.env, "owner/repo.git")).rejects.toThrow();
	});

	it("refuses a child that has the credentialed gitconfig but not the nonce", async () => {
		backend = await start();
		server = await serve(backend);
		const { AI_REVIEW_GIT_NONCE: _nonce, ...withoutNonce } = backend.gitEnv;

		await expect(fill(withoutNonce, "owner/repo.git")).rejects.toThrow();
		await expect(
			fill(
				{ ...backend.gitEnv, AI_REVIEW_GIT_NONCE: "0".repeat(32) },
				"owner/repo.git",
			),
		).rejects.toThrow();
		expect(backend.env.AI_REVIEW_GIT_NONCE).toBeUndefined();
	});

	it("keeps the nonce out of every file the backend wrote", async () => {
		backend = await start();
		const dir = dirname(backend.env.GIT_CONFIG_GLOBAL ?? "");
		for (const name of [
			"gitconfig",
			"gitconfig-credentials",
			"git-credential-helper.mjs",
		]) {
			expect(await readFile(join(dir, name), "utf8")).not.toContain(
				backend.credentialNonce ?? "missing",
			);
		}
	});

	it("keeps an issued token out of every file the backend wrote", async () => {
		backend = await start();
		server = await serve(backend, "ghs_unique_marker_4711");
		await fill(backend.gitEnv, "owner/repo.git");

		const dir = dirname(backend.env.GIT_CONFIG_GLOBAL ?? "");
		for (const name of [
			"gitconfig",
			"gitconfig-credentials",
			"git-credential-helper.mjs",
		]) {
			expect(await readFile(join(dir, name), "utf8")).not.toContain(
				"ghs_unique_marker_4711",
			);
		}
	});

	it("runs the helper from a home whose path has a space, quotes and a hash", async () => {
		const awkward = join(base, 'ho me\'s #1 "q"');
		backend = await start(awkward);
		server = await serve(backend);

		const granted = await fill(backend.gitEnv, "owner/repo.git");
		expect(granted.stdout.toString()).toContain("password=ghs_secret");
	});

	it("configures no helper, no socket and no separate git env when credentials are not asked for", async () => {
		backend = await start(join(base, "home"), false);
		expect(backend.credentialSocket).toBeNull();
		expect(backend.gitEnv).toEqual(backend.env);
		const config = await readFile(backend.env.GIT_CONFIG_GLOBAL ?? "", "utf8");
		expect(config).not.toContain("github.com");
	});

	it("starts again on a root whose run directory already exists, and empties it", async () => {
		backend = await start();
		server = await serve(backend);
		await server.close();
		server = undefined;
		await backend.stop();
		await writeFile(join(base, "root", "run", "leftover"), "x");

		backend = await start();

		await expect(
			readFile(join(base, "root", "run", "leftover"), "utf8"),
		).rejects.toThrow();
	});
});

const runHelper = (args: string[], env: Record<string, string> = {}) =>
	new Promise<{ code: number | null; stdout: string; stderr: string }>(
		(resolve) => {
			const scriptPath = join(base, "helper.mjs");
			const child = spawn(process.execPath, [scriptPath, ...args], {
				env: { PATH: process.env.PATH ?? "", ...env },
			});
			let stdout = "";
			let stderr = "";
			child.stdout.on("data", (d) => {
				stdout += d;
			});
			child.stderr.on("data", (d) => {
				stderr += d;
			});
			child.on("close", (code) => resolve({ code, stdout, stderr }));
			child.stdin.end("protocol=https\nhost=github.com\npath=o/r\n\n");
		},
	);

describe("credential helper script", () => {
	beforeEach(async () => {
		const { CREDENTIAL_HELPER_SOURCE } = await import(
			"./credential-helper-script.js"
		);
		await writeFile(join(base, "helper.mjs"), CREDENTIAL_HELPER_SOURCE);
	});

	it("names the reason on stderr and prints nothing when the watcher is not listening", async () => {
		const result = await runHelper([join(base, "missing.sock"), "get"]);
		expect(result.code).toBe(0);
		expect(result.stdout).toBe("");
		expect(result.stderr).toMatch(/git-credential-helper: ENOENT/);
	});

	it.each([
		"store",
		"erase",
	])("ignores git's %s action without touching the socket", async (action) => {
		const result = await runHelper([join(base, "missing.sock"), action]);
		expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
	});

	it("exits cleanly when called with no arguments", async () => {
		expect(await runHelper([])).toEqual({ code: 0, stdout: "", stderr: "" });
	});

	it("exits 0 with no output when the watcher closes the connection without replying", async () => {
		await mkdir(join(base, "s"));
		const socketPath = join(base, "s", "x.sock");
		const silent = createServer({ allowHalfOpen: true }, (socket) => {
			socket.on("data", () => socket.end());
		});
		await new Promise<void>((resolve) => silent.listen(socketPath, resolve));

		const result = await runHelper([socketPath, "get"]);
		await new Promise((resolve) => silent.close(resolve));

		expect(result).toEqual({ code: 0, stdout: "", stderr: "" });
	});
});
