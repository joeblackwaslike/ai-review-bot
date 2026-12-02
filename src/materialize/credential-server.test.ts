import { mkdir, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	type CredentialServer,
	credentialSocketPath,
	startCredentialServer,
} from "./credential-server.js";

let dir: string;
let server: CredentialServer | undefined;
let clock: number;
const mint = vi.fn();

beforeEach(async () => {
	dir = await mkdtemp("/tmp/cred-");
	clock = 1_000_000;
	mint.mockReset().mockImplementation(async () => ({
		token: `tok-${mint.mock.calls.length}`,
		expiresAtMs: clock + 60 * 60_000,
	}));
});

afterEach(async () => {
	await server?.close();
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

const start = async () => {
	server = await startCredentialServer({
		socketPath: credentialSocketPath(dir),
		owner: "Owner",
		repo: "repo",
		mintToken: mint,
		now: () => clock,
	});
	return server;
};

const ask = (socketPath: string, request: string): Promise<string> =>
	new Promise((resolve, reject) => {
		const socket = connect(socketPath);
		let out = "";
		socket.setEncoding("utf8");
		socket.on("data", (chunk: string) => {
			out += chunk;
		});
		socket.on("close", () => resolve(out));
		socket.on("error", reject);
		socket.end(request);
	});

const request = (path = "owner/repo.git", extra = "") =>
	`protocol=https\nhost=github.com\npath=${path}\n${extra}\n`;

describe("startCredentialServer", () => {
	it("answers a github.com request for its repository with a token", async () => {
		const { socketPath } = await start();
		expect(await ask(socketPath, request())).toBe(
			"username=x-access-token\npassword=tok-1\n\n",
		);
	});

	it("matches the repository path regardless of case or a .git suffix", async () => {
		const { socketPath } = await start();
		expect(await ask(socketPath, request("OWNER/Repo"))).toContain("password=");
	});

	it.each([
		["another repository", request("owner/other.git")],
		["another owner", request("intruder/repo.git")],
		[
			"another host",
			"protocol=https\nhost=evil.example\npath=owner/repo.git\n\n",
		],
		["plain http", "protocol=http\nhost=github.com\npath=owner/repo.git\n\n"],
		["no path", "protocol=https\nhost=github.com\n\n"],
	])("answers nothing for %s", async (_name, req) => {
		const { socketPath } = await start();
		expect(await ask(socketPath, req)).toBe("");
		expect(mint).not.toHaveBeenCalled();
	});

	it("reuses one token until 15 minutes before it expires, then mints again", async () => {
		const { socketPath } = await start();
		await ask(socketPath, request());
		await ask(socketPath, request());
		expect(mint).toHaveBeenCalledTimes(1);
		clock += 46 * 60_000;
		expect(await ask(socketPath, request())).toContain("password=tok-2");
		expect(mint).toHaveBeenCalledTimes(2);
	});

	it("mints once for concurrent requests", async () => {
		const { socketPath } = await start();
		await Promise.all([1, 2, 3].map(() => ask(socketPath, request())));
		expect(mint).toHaveBeenCalledTimes(1);
	});

	it("answers nothing and keeps serving after a mint failure", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		mint.mockRejectedValueOnce(new Error("github down"));
		const { socketPath } = await start();
		expect(await ask(socketPath, request())).toBe("");
		expect(await ask(socketPath, request())).toContain("password=");
		error.mockRestore();
	});

	it("creates the socket directory private to the user and replaces a stale socket", async () => {
		await mkdir(join(dir, "run"));
		await writeFile(credentialSocketPath(dir), "stale");
		const { socketPath } = await start();
		expect((await stat(join(dir, "run"))).mode & 0o777).toBe(0o700);
		expect(await ask(socketPath, request())).toContain("password=");
	});

	it("removes the socket on close", async () => {
		const { socketPath, close } = await start();
		await close();
		server = undefined;
		await expect(stat(socketPath)).rejects.toThrow();
	});

	it("rejects a socket path too long for a Unix socket", async () => {
		await expect(
			startCredentialServer({
				socketPath: join(dir, "x".repeat(120)),
				owner: "o",
				repo: "r",
				mintToken: mint,
			}),
		).rejects.toThrow("over the 100");
	});
});
