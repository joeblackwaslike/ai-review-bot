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
const NONCE = "n".repeat(32);
const mint = vi.fn();

beforeEach(async () => {
	dir = await mkdtemp("/tmp/cred-");
	clock = 1_000_000;
	vi.spyOn(console, "error").mockImplementation(() => {});
	mint.mockReset().mockImplementation(async () => ({
		token: `tok-${mint.mock.calls.length}`,
		expiresAtMs: clock + 60 * 60_000,
	}));
});

afterEach(async () => {
	vi.restoreAllMocks();
	await server?.close();
	server = undefined;
	await rm(dir, { recursive: true, force: true });
});

const start = async () => {
	server = await startCredentialServer({
		socketPath: credentialSocketPath(dir),
		owner: "Owner",
		repo: "repo",
		nonce: NONCE,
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
	`ai-review-nonce=${NONCE}\nprotocol=https\nhost=github.com\npath=${path}\n${extra}\n`;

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
			`ai-review-nonce=${NONCE}\nprotocol=https\nhost=evil.example\npath=owner/repo.git\n\n`,
		],
		[
			"plain http",
			`ai-review-nonce=${NONCE}\nprotocol=http\nhost=github.com\npath=owner/repo.git\n\n`,
		],
		[
			"no path",
			`ai-review-nonce=${NONCE}\nprotocol=https\nhost=github.com\n\n`,
		],
		["a path with an extra segment", request("owner/repo/extra")],
		["a path with a trailing slash", request("owner/repo/")],
		[
			"a host with a port",
			`ai-review-nonce=${NONCE}\nprotocol=https\nhost=github.com:443\npath=owner/repo.git\n\n`,
		],
		[
			"a subdomain",
			`ai-review-nonce=${NONCE}\nprotocol=https\nhost=www.github.com\npath=owner/repo.git\n\n`,
		],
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

	it("mints once for concurrent requests that arrive while the first mint is still running", async () => {
		let release: (token: { token: string; expiresAtMs: number }) => void =
			() => {};
		mint.mockImplementation(
			() =>
				new Promise((resolve) => {
					release = resolve;
				}),
		);
		const { socketPath } = await start();
		const replies = [1, 2, 3].map(() => ask(socketPath, request()));
		await vi.waitFor(() => expect(mint).toHaveBeenCalledTimes(1));
		await new Promise((resolve) => setTimeout(resolve, 200));
		release({ token: "tok-shared", expiresAtMs: clock + 60 * 60_000 });

		const answers = await Promise.all(replies);
		expect(answers.every((a) => a.includes("password=tok-shared"))).toBe(true);
		expect(mint).toHaveBeenCalledTimes(1);
	});

	it("accepts the host in any letter case", async () => {
		const { socketPath } = await start();
		const mixed = `ai-review-nonce=${NONCE}\nprotocol=https\nhost=GitHub.COM\npath=owner/repo.git\n\n`;
		expect(await ask(socketPath, mixed)).toContain("password=");
	});

	it("gives up on a mint that never settles and serves the next request once minting works", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		let mintSignal: AbortSignal | undefined;
		mint.mockImplementationOnce((signal: AbortSignal) => {
			mintSignal = signal;
			return new Promise(() => {});
		});
		server = await startCredentialServer({
			socketPath: credentialSocketPath(dir),
			owner: "Owner",
			repo: "repo",
			nonce: NONCE,
			mintToken: mint,
			mintTimeoutMs: 50,
			now: () => clock,
		});

		expect(await ask(server.socketPath, request())).toBe("");
		expect(error).toHaveBeenCalledWith("git credential request failed", {
			repo: "Owner/repo",
			reason: "minting a token took over 50ms",
		});
		expect(mintSignal?.aborted).toBe(true);
		clock += 31_000;
		expect(await ask(server.socketPath, request())).toContain("password=");
		error.mockRestore();
	});

	it("answers a request that ends without a blank line", async () => {
		const { socketPath } = await start();
		const reply = await ask(
			socketPath,
			`ai-review-nonce=${NONCE}\nprotocol=https\nhost=github.com\npath=owner/repo.git\n`,
		);
		expect(reply).toContain("password=tok-1");
	});

	it("drops a request over the size limit without minting", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { socketPath } = await start();
		expect(await ask(socketPath, `path=${"x".repeat(5000)}`)).toBe("");
		expect(mint).not.toHaveBeenCalled();
		expect(error).toHaveBeenCalledWith(
			"git credential request over the size limit",
		);
		error.mockRestore();
	});

	it("counts the size limit in bytes, not characters", async () => {
		const { socketPath } = await start();
		expect(await ask(socketPath, `path=${"é".repeat(2100)}`)).toBe("");
		expect(mint).not.toHaveBeenCalled();
	});

	it("logs which fields it refused, without any token", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { socketPath } = await start();
		await ask(socketPath, request("owner/other.git"));
		expect(error).toHaveBeenCalledWith("git credential request refused", {
			reason: "not the watched repository",
			protocol: "https",
			host: "github.com",
			path: "owner/other.git",
			expected: "Owner/repo",
		});
		error.mockRestore();
	});

	it("answers nothing for a request with no nonce or the wrong one, and never logs the nonce", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { socketPath } = await start();
		const bare = "protocol=https\nhost=github.com\npath=owner/repo.git\n\n";
		const wrong = `ai-review-nonce=${"x".repeat(32)}\n${bare}`;

		expect(await ask(socketPath, bare)).toBe("");
		expect(await ask(socketPath, wrong)).toBe("");
		expect(mint).not.toHaveBeenCalled();
		expect(JSON.stringify(error.mock.calls)).not.toContain(NONCE);
		expect(JSON.stringify(error.mock.calls)).not.toContain("x".repeat(32));
		error.mockRestore();
	});

	it("treats the first nonce line as authoritative, so a later duplicate cannot replace it", async () => {
		const { socketPath } = await start();
		const forged = `ai-review-nonce=${"x".repeat(32)}\n${request()}`;
		expect(await ask(socketPath, forged)).toBe("");
		const forgedAfter = `${request()}ai-review-nonce=${"x".repeat(32)}\n\n`;
		expect(await ask(socketPath, forgedAfter)).toContain("password=");
	});

	it("throws the original error when the refresh failed, the old token expired and the backoff has not ended", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { socketPath } = await start();
		await ask(socketPath, request());
		clock += 61 * 60_000;
		mint.mockRejectedValue(new Error("rate limited"));
		await ask(socketPath, request());
		clock += 5_000;
		await ask(socketPath, request());

		expect(mint).toHaveBeenCalledTimes(2);
		expect(error).toHaveBeenLastCalledWith("git credential request failed", {
			repo: "Owner/repo",
			reason: "rate limited",
		});
		error.mockRestore();
	});

	it("rejects a nonce too short to be a secret", async () => {
		await expect(
			startCredentialServer({
				socketPath: credentialSocketPath(dir),
				owner: "o",
				repo: "r",
				nonce: "abc",
				mintToken: mint,
			}),
		).rejects.toThrow("too short");
	});

	it("seeds its cache with the token it was given instead of minting", async () => {
		server = await startCredentialServer({
			socketPath: credentialSocketPath(dir),
			owner: "Owner",
			repo: "repo",
			nonce: NONCE,
			mintToken: mint,
			initialToken: { token: "tok-seed", expiresAtMs: clock + 60 * 60_000 },
			now: () => clock,
		});
		expect(await ask(server.socketPath, request())).toContain("tok-seed");
		expect(mint).not.toHaveBeenCalled();
	});

	it("does not retry a failed refresh for 30 seconds", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		mint.mockRejectedValue(new Error("rate limited"));
		const { socketPath } = await start();

		await ask(socketPath, request());
		await ask(socketPath, request());
		expect(mint).toHaveBeenCalledTimes(1);

		clock += 31_000;
		await ask(socketPath, request());
		expect(mint).toHaveBeenCalledTimes(2);
		error.mockRestore();
	});

	it("can be closed twice without an error", async () => {
		const { close } = await start();
		await close();
		await expect(close()).resolves.toBeUndefined();
		server = undefined;
	});

	it("keeps serving a token that has not expired when a refresh fails", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { socketPath } = await start();
		await ask(socketPath, request());
		clock += 50 * 60_000;
		mint.mockRejectedValueOnce(new Error("rate limited"));

		expect(await ask(socketPath, request())).toContain("password=tok-1");
		error.mockRestore();
	});

	it("answers nothing when the refresh fails and the old token has expired", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		const { socketPath } = await start();
		await ask(socketPath, request());
		clock += 61 * 60_000;
		mint.mockRejectedValueOnce(new Error("rate limited"));

		expect(await ask(socketPath, request())).toBe("");
		expect(error).toHaveBeenCalledWith("git credential request failed", {
			repo: "Owner/repo",
			reason: "rate limited",
		});
		error.mockRestore();
	});

	it("refuses to start over a socket another process is serving, and leaves that server working", async () => {
		const { socketPath } = await start();

		await expect(
			startCredentialServer({
				socketPath,
				owner: "Owner",
				repo: "repo",
				nonce: NONCE,
				mintToken: mint,
			}),
		).rejects.toThrow("already serving git credentials");

		expect(await ask(socketPath, request())).toContain("password=");
	});

	it("closes promptly while a client holds a connection open", async () => {
		const { socketPath, close } = await start();
		const held = connect(socketPath);
		await new Promise((resolve) => held.once("connect", resolve));
		held.write("protocol=https\n");
		await new Promise((resolve) => setTimeout(resolve, 50));

		const started = Date.now();
		await close();
		server = undefined;

		expect(Date.now() - started).toBeLessThan(2000);
		held.destroy();
	});

	it("restricts the socket itself to its owner", async () => {
		const { socketPath } = await start();
		expect((await stat(socketPath)).mode & 0o777).toBe(0o600);
	});

	it("answers nothing and keeps serving after a mint failure", async () => {
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		mint.mockRejectedValueOnce(new Error("github down"));
		const { socketPath } = await start();
		expect(await ask(socketPath, request())).toBe("");
		clock += 31_000;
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
				nonce: NONCE,
				mintToken: mint,
			}),
		).rejects.toThrow("over the 100");
	});
});
