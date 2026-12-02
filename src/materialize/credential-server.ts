import { chmod, mkdir, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { dirname, join } from "node:path";

const MAX_REQUEST_BYTES = 4096;
const REQUEST_TIMEOUT_MS = 10_000;
const REFRESH_MARGIN_MS = 15 * 60_000;
const SOCKET_PATH_LIMIT = 100;

/** A short-lived GitHub token and the time it stops working. */
export interface MintedToken {
	token: string;
	expiresAtMs: number;
}

/** Running credential server; `close` stops listening and removes the socket. */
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
		if (at > 0) fields.set(line.slice(0, at), line.slice(at + 1));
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
		fields.get("host") !== "github.com"
	) {
		return false;
	}
	const path = (fields.get("path") ?? "").replace(/\.git$/, "").toLowerCase();
	return path === `${owner}/${repo}`.toLowerCase();
}

/**
 * Answers git credential requests for one repository over a Unix socket. The reply is a
 * read-only installation token minted on demand and reused until 15 minutes before it
 * expires. A request for any other host, protocol or repository gets an empty reply, so
 * git falls back to no credentials. The socket lives in a directory only the current user
 * can enter.
 */
export async function startCredentialServer(opts: {
	socketPath: string;
	owner: string;
	repo: string;
	mintToken: () => Promise<MintedToken>;
	now?: () => number;
}): Promise<CredentialServer> {
	const { socketPath, owner, repo, mintToken, now = Date.now } = opts;
	if (socketPath.length > SOCKET_PATH_LIMIT) {
		throw new Error(
			`credential socket path is ${socketPath.length} characters, over the ${SOCKET_PATH_LIMIT} a Unix socket allows: ${socketPath}`,
		);
	}
	const socketDir = dirname(socketPath);
	await mkdir(socketDir, { recursive: true, mode: 0o700 });
	await chmod(socketDir, 0o700);
	await rm(socketPath, { force: true });

	let cached: MintedToken | undefined;
	let minting: Promise<MintedToken> | undefined;
	const currentToken = async (): Promise<string> => {
		if (cached && cached.expiresAtMs - REFRESH_MARGIN_MS > now()) {
			return cached.token;
		}
		minting ??= mintToken().finally(() => {
			minting = undefined;
		});
		cached = await minting;
		return cached.token;
	};

	const answer = async (socket: Socket, raw: string) => {
		const fields = parseRequest(raw);
		if (!matchesRepo(fields, owner, repo)) {
			socket.end();
			return;
		}
		try {
			const token = await currentToken();
			socket.end(`username=x-access-token\npassword=${token}\n\n`);
		} catch (err) {
			console.error("git credential request failed", err);
			socket.end();
		}
	};

	const server: Server = createServer({ allowHalfOpen: true }, (socket) => {
		let raw = "";
		let answered = false;
		const finish = () => {
			if (answered) return;
			answered = true;
			void answer(socket, raw);
		};
		socket.setEncoding("utf8");
		socket.setTimeout(REQUEST_TIMEOUT_MS, () => socket.destroy());
		socket.on("error", () => socket.destroy());
		socket.on("data", (chunk: string) => {
			raw += chunk;
			if (raw.length > MAX_REQUEST_BYTES) {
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

	return {
		socketPath,
		close: async () => {
			await new Promise<void>((resolve) => server.close(() => resolve()));
			await rm(socketPath, { force: true });
		},
	};
}
