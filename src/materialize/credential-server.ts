import { timingSafeEqual } from "node:crypto";
import { chmod, mkdir, rm } from "node:fs/promises";
import { connect, createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";

const MAX_REQUEST_BYTES = 4096;
const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_MARGIN_MS = 15 * 60_000;
const SOCKET_PATH_LIMIT = 100;
const PROBE_TIMEOUT_MS = 2000;
const FAILURE_BACKOFF_MS = 30_000;
const MINT_TIMEOUT_MS = 8000;
const NONCE_FIELD = "ai-review-nonce";

/** A short-lived GitHub token and the time it stops working. */
export interface MintedToken {
	token: string;
	expiresAtMs: number;
}

/** Running credential server; `close` stops listening, drops open connections and removes the socket. */
export interface CredentialServer {
	socketPath: string;
	close(): Promise<void>;
}

/** Where the watcher listens for git credential requests under the backend root. */
export const credentialSocketPath = (root: string): string =>
	join(root, "run", "git-credential.sock");

function parseRequest(raw: string): Map<string, string> {
	const fields = new Map<string, string>();
	for (const line of raw.split("\n")) {
		const at = line.indexOf("=");
		if (at > 0 && !fields.has(line.slice(0, at))) {
			fields.set(line.slice(0, at), line.slice(at + 1));
		}
	}
	return fields;
}

function matchesRepo(
	fields: Map<string, string>,
	owner: string,
	repo: string,
): boolean {
	if (
		fields.get("protocol") !== "https" ||
		fields.get("host")?.toLowerCase() !== "github.com"
	) {
		return false;
	}
	const path = (fields.get("path") ?? "").replace(/\.git$/, "").toLowerCase();
	return path === `${owner}/${repo}`.toLowerCase();
}

function isServed(socketPath: string): Promise<boolean> {
	return new Promise((resolve) => {
		const probe = connect(socketPath);
		const settle = (served: boolean) => {
			probe.destroy();
			resolve(served);
		};
		probe.setTimeout(PROBE_TIMEOUT_MS, () => {
			settle(true);
		});
		probe.once("connect", () => {
			settle(true);
		});
		probe.once("error", () => {
			settle(false);
		});
	});
}

function boundedMint(
	mintToken: (signal: AbortSignal) => Promise<MintedToken>,
	timeoutMs: number,
): Promise<MintedToken> {
	const controller = new AbortController();
	let timer: NodeJS.Timeout | undefined;
	const timedOut = new Promise<never>((_, reject) => {
		timer = setTimeout(() => {
			controller.abort();
			reject(new Error(`minting a token took over ${timeoutMs}ms`));
		}, timeoutMs);
	});
	return Promise.race([mintToken(controller.signal), timedOut]).finally(() => {
		clearTimeout(timer);
	});
}

function nonceMatches(given: string | undefined, expected: string): boolean {
	const a = Buffer.from(given ?? "");
	const b = Buffer.from(expected);
	return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * Answers git credential requests for one repository over a Unix socket. The reply is a
 * read-only installation token minted on demand and reused until 15 minutes before it
 * expires; if a refresh fails, a token that has not yet expired is still served. A request
 * for any other host, protocol or repository gets an empty reply, so git falls back to no
 * credentials. A request must also carry `nonce`, which the helper reads from the
 * environment git gives it, so a process that knows the socket path but was never handed
 * that environment gets nothing. The socket lives in a directory only the current user can
 * enter, and starting over a socket another process is serving is an error. A process of
 * the same user that can read another process's environment can still obtain the nonce.
 */
export async function startCredentialServer(opts: {
	socketPath: string;
	owner: string;
	repo: string;
	nonce: string;
	/** Mints a token; `signal` aborts when the mint has taken longer than `mintTimeoutMs`. */
	mintToken: (signal: AbortSignal) => Promise<MintedToken>;
	initialToken?: MintedToken;
	/** Longest a mint may take before requests give up on it; stays under the helper's 10s wait. */
	mintTimeoutMs?: number;
	now?: () => number;
}): Promise<CredentialServer> {
	const { socketPath, owner, repo, nonce, mintToken, now = Date.now } = opts;
	const mintTimeoutMs = opts.mintTimeoutMs ?? MINT_TIMEOUT_MS;
	if (nonce.length < 16) throw new Error("credential nonce is too short");
	const pathBytes = Buffer.byteLength(socketPath);
	if (pathBytes > SOCKET_PATH_LIMIT) {
		throw new Error(
			`credential socket path is ${pathBytes} bytes, over the ${SOCKET_PATH_LIMIT} a Unix socket allows: ${socketPath}`,
		);
	}
	const socketDir = dirname(socketPath);
	await mkdir(socketDir, { recursive: true, mode: 0o700 });
	await chmod(socketDir, 0o700);
	if (await isServed(socketPath)) {
		throw new Error(
			`another process is already serving git credentials at ${socketPath}`,
		);
	}
	await rm(socketPath, { force: true });

	let cached: MintedToken | undefined = opts.initialToken;
	let minting: Promise<MintedToken> | undefined;
	let lastFailure: { at: number; error: unknown } | undefined;
	const currentToken = async (): Promise<string> => {
		if (cached && cached.expiresAtMs - REFRESH_MARGIN_MS > now()) {
			return cached.token;
		}
		const usable = cached && cached.expiresAtMs > now() ? cached : undefined;
		if (lastFailure && now() - lastFailure.at < FAILURE_BACKOFF_MS) {
			if (usable) return usable.token;
			throw lastFailure.error;
		}
		minting ??= boundedMint(mintToken, mintTimeoutMs).finally(() => {
			minting = undefined;
		});
		try {
			cached = await minting;
			lastFailure = undefined;
		} catch (error) {
			lastFailure = { at: now(), error };
			if (usable) return usable.token;
			throw error;
		}
		return cached.token;
	};

	const answer = async (socket: Socket, raw: string) => {
		if (raw.trim() === "") {
			socket.end();
			return;
		}
		const fields = parseRequest(raw);
		const refuse = (reason: string) => {
			console.error("git credential request refused", {
				reason,
				protocol: fields.get("protocol"),
				host: fields.get("host"),
				path: fields.get("path"),
				expected: `${owner}/${repo}`,
			});
			socket.end();
		};
		if (!nonceMatches(fields.get(NONCE_FIELD), nonce)) {
			refuse("missing or wrong nonce");
			return;
		}
		if (!matchesRepo(fields, owner, repo)) {
			refuse("not the watched repository");
			return;
		}
		try {
			const token = await currentToken();
			socket.end(`username=x-access-token\npassword=${token}\n\n`);
		} catch (error) {
			console.error("git credential request failed", {
				repo: `${owner}/${repo}`,
				reason: error instanceof Error ? error.message : String(error),
			});
			socket.end();
		}
	};

	const open = new Set<Socket>();
	const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
		open.add(socket);
		socket.on("close", () => open.delete(socket));
		let raw = "";
		let answered = false;
		const finish = () => {
			if (answered) return;
			answered = true;
			void answer(socket, raw);
		};
		socket.setEncoding("utf8");
		socket.setTimeout(REQUEST_TIMEOUT_MS, () => {
			console.error("git credential request timed out");
			socket.destroy();
		});
		socket.on("error", () => socket.destroy());
		socket.on("data", (chunk: string) => {
			raw += chunk;
			if (Buffer.byteLength(raw) > MAX_REQUEST_BYTES) {
				console.error("git credential request over the size limit");
				socket.destroy();
				return;
			}
			if (raw.includes("\n\n")) finish();
		});
		socket.on("end", finish);
	});

	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(socketPath, () => {
			server.off("error", reject);
			resolve();
		});
	});
	let closing: Promise<void> | undefined;
	const close = (): Promise<void> => {
		closing ??= (async () => {
			for (const socket of open) socket.destroy();
			try {
				await new Promise<void>((resolve, reject) => {
					server.close((err) => {
						err ? reject(err) : resolve();
					});
				});
			} finally {
				await rm(socketPath, { force: true });
			}
		})();
		return closing;
	};
	try {
		await chmod(socketPath, 0o600);
	} catch (error) {
		await close().catch(() => undefined);
		throw error;
	}

	return { socketPath, close };
}
