import { randomBytes } from "node:crypto";
import {
	link,
	mkdir,
	open,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const POLL_MS = 50;
const STALE_GUARD_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;

/** A held lock; `release` frees it. */
export interface LockHandle {
	release(): Promise<void>;
}

function isErrno(err: unknown, code: string): boolean {
	return (err as NodeJS.ErrnoException | undefined)?.code === code;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return !isErrno(err, "ESRCH");
	}
}

function randomSuffix(): string {
	return randomBytes(6).toString("hex");
}

function newOwner(): string {
	return `${process.pid}:${randomSuffix()}`;
}

async function readOwner(path: string): Promise<string | null> {
	try {
		return await readFile(path, "utf8");
	} catch (err) {
		if (isErrno(err, "ENOENT")) return null;
		throw err;
	}
}

function ownerIsLive(content: string): boolean {
	const pid = Number.parseInt(content, 10);
	return Number.isInteger(pid) && pid > 0 && isAlive(pid);
}

function handleFor(path: string, owner: string): LockHandle {
	return {
		async release() {
			if ((await readOwner(path)) === owner) await rm(path, { force: true });
		},
	};
}

async function createExclusive(path: string, owner: string): Promise<boolean> {
	const tmp = `${path}.${randomSuffix()}.tmp`;
	await writeFile(tmp, owner);
	try {
		await link(tmp, path);
		return true;
	} catch (err) {
		if (isErrno(err, "EEXIST")) return false;
		throw err;
	} finally {
		await rm(tmp, { force: true });
	}
}

async function dropStaleGuard(guard: string): Promise<void> {
	try {
		const { mtimeMs } = await stat(guard);
		if (Date.now() - mtimeMs > STALE_GUARD_MS) await rm(guard, { force: true });
	} catch (err) {
		if (!isErrno(err, "ENOENT")) throw err;
	}
}

type Takeover = "taken" | "held" | "gone";

async function takeOver(path: string, owner: string): Promise<Takeover> {
	const guard = `${path}.takeover`;
	let guardFile: Awaited<ReturnType<typeof open>>;
	try {
		guardFile = await open(guard, "wx");
	} catch (err) {
		if (!isErrno(err, "EEXIST")) throw err;
		await dropStaleGuard(guard);
		return "held";
	}
	await guardFile.close();
	try {
		const current = await readOwner(path);
		if (current === null) return "gone";
		if (ownerIsLive(current)) return "held";
		const tmp = `${path}.${randomSuffix()}.tmp`;
		await writeFile(tmp, owner);
		await rename(tmp, path);
		return "taken";
	} finally {
		await rm(guard, { force: true });
	}
}

/**
 * Takes the named lock without waiting. Returns null when a live pid holds it.
 * Creation is atomic with the owner inside; stale takeovers are serialized
 * through a guard file and re-check the owner under the guard.
 */
export async function tryLock(
	lockDir: string,
	name: string,
): Promise<LockHandle | null> {
	await mkdir(lockDir, { recursive: true });
	const path = join(lockDir, `${name}.lock`);
	const owner = newOwner();
	for (;;) {
		if (await createExclusive(path, owner)) return handleFor(path, owner);
		const current = await readOwner(path);
		if (current === null) continue;
		if (ownerIsLive(current)) return null;
		const result = await takeOver(path, owner);
		if (result === "taken") return handleFor(path, owner);
		if (result === "held") return null;
	}
}

/**
 * Runs `fn` under the named lock, polling every 50 ms until it is free.
 * Throws if the lock is not acquired within `timeoutMs` (default 20 minutes).
 */
export async function withLock<T>(
	lockDir: string,
	name: string,
	fn: () => Promise<T>,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	let handle = await tryLock(lockDir, name);
	while (handle === null) {
		if (Date.now() >= deadline) {
			throw new Error(
				`timed out after ${timeoutMs}ms waiting for lock "${name}"`,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		handle = await tryLock(lockDir, name);
	}
	try {
		return await fn();
	} finally {
		await handle.release();
	}
}
