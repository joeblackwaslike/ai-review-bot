import { randomBytes } from "node:crypto";
import {
	type FileHandle,
	link,
	mkdir,
	open,
	readdir,
	readFile,
	rename,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";

const POLL_MS = 50;
const STALE_GUARD_MS = 5000;
const DEFAULT_TIMEOUT_MS = 20 * 60 * 1000;
const NAME_RE = /^[A-Za-z0-9._-]+$/;
const heldOwners = new Set<string>();

/** A held lock; `release` frees it, `retire` abandons it after release failed. */
export interface LockHandle {
	release(): Promise<void>;
	retire(): void;
}

/** Thrown by `withLock` when the lock is not acquired in time. */
export class LockTimeoutError extends Error {
	constructor(
		readonly path: string,
		readonly lockName: string,
		timeoutMs: number,
	) {
		super(`timed out after ${timeoutMs}ms waiting for lock "${lockName}"`);
		this.name = "LockTimeoutError";
	}
}

/** True when `err` is a Node error with the given errno `code`. */
export function isErrno(err: unknown, code: string): boolean {
	return err instanceof Error && "code" in err && err.code === code;
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return isErrno(error, "EPERM");
	}
}

function assertLockName(name: string): void {
	if (!NAME_RE.test(name) || name === "." || name === "..") {
		throw new Error(
			`invalid lock name ${JSON.stringify(name)}: use letters, digits, ".", "_" and "-"`,
		);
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
	} catch (error) {
		if (isErrno(error, "ENOENT")) return null;
		throw error;
	}
}

function ownerIsLive(content: string): boolean {
	const pid = Number.parseInt(content, 10);
	if (!Number.isInteger(pid) || pid <= 0) return false;
	if (pid === process.pid) return heldOwners.has(content);
	return isAlive(pid);
}

function handleFor(path: string, owner: string): LockHandle {
	return {
		async release() {
			const current = await readOwner(path);
			if (current === owner) {
				await rm(path, { force: true });
			} else if (current !== null) {
				console.warn("lock was taken over before release", {
					path,
					owner,
					current,
				});
			}
			heldOwners.delete(owner);
		},
		retire() {
			heldOwners.delete(owner);
		},
	};
}

/**
 * Releases `handle`, retrying once. If the retry also fails the owner is
 * retired, so a later same-process `tryLock` takes the leftover file over like
 * any stale lock, and the release error is thrown.
 */
export async function releaseOrRetire(handle: LockHandle): Promise<void> {
	try {
		await handle.release();
	} catch {
		try {
			await handle.release();
		} catch (error) {
			handle.retire();
			throw error;
		}
	}
}

async function createExclusive(path: string, owner: string): Promise<boolean> {
	const tmp = `${path}.${randomSuffix()}.tmp`;
	try {
		await writeFile(tmp, owner);
		await link(tmp, path);
		return true;
	} catch (error) {
		if (isErrno(error, "EEXIST")) return false;
		throw error;
	} finally {
		await rm(tmp, { force: true });
	}
}

/**
 * Removes a takeover guard whose recorded owner is no longer live, or an
 * unowned (empty) guard older than 5 s. A small stat/rm race remains: a guard
 * replaced between the check and the `rm` can be removed.
 */
async function dropStaleGuard(guard: string): Promise<void> {
	try {
		const recorded = await readFile(guard, "utf8");
		if (/^\d+:\S+$/.test(recorded)) {
			if (!ownerIsLive(recorded)) await rm(guard, { force: true });
			return;
		}
		const { mtimeMs } = await stat(guard);
		if (Date.now() - mtimeMs > STALE_GUARD_MS) await rm(guard, { force: true });
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
	}
}

type Takeover = "taken" | "held" | "gone";

async function takeOver(path: string, owner: string): Promise<Takeover> {
	const guard = `${path}.takeover`;
	let guardFile: FileHandle;
	try {
		guardFile = await open(guard, "wx");
	} catch (error) {
		if (!isErrno(error, "EEXIST")) throw error;
		await dropStaleGuard(guard);
		return "held";
	}
	try {
		try {
			await guardFile.writeFile(owner);
		} finally {
			await guardFile.close();
		}
		const current = await readOwner(path);
		if (current === null) return "gone";
		if (ownerIsLive(current)) return "held";
		const tmp = `${path}.${randomSuffix()}.tmp`;
		try {
			await writeFile(tmp, owner);
			await rename(tmp, path);
		} catch (error) {
			await rm(tmp, { force: true });
			throw error;
		}
		return "taken";
	} finally {
		await rm(guard, { force: true });
	}
}

/**
 * Takes the named lock without waiting. The held-owner set assumes one thread
 * per process (`worker_threads` are unsupported). Returns null when a live pid holds it.
 * It exists next to `defaultWithLock` (src/auth.ts) because holds last minutes
 * (clones, fetches): it is async, takes an explicit lock dir and no
 * `process.env`, and decides staleness by pid rather than by age.
 * Creation is atomic with the owner inside; stale takeovers are serialized
 * through a guard file and re-check the owner under the guard.
 */
export async function tryLock(
	lockDir: string,
	name: string,
): Promise<LockHandle | null> {
	assertLockName(name);
	await mkdir(lockDir, { recursive: true });
	const path = join(lockDir, `${name}.lock`);
	const owner = newOwner();
	heldOwners.add(owner);
	let acquired = false;
	try {
		for (;;) {
			if (await createExclusive(path, owner)) {
				acquired = true;
				return handleFor(path, owner);
			}
			const current = await readOwner(path);
			if (current === null) continue;
			if (ownerIsLive(current)) return null;
			const result = await takeOver(path, owner);
			if (result === "taken") {
				acquired = true;
				return handleFor(path, owner);
			}
			if (result === "held") return null;
		}
	} finally {
		if (!acquired) heldOwners.delete(owner);
	}
}

/**
 * Removes every lock, temp and takeover file in `lockDir`. Call at startup or
 * after a snapshot restore, where pids restart and old owners look alive.
 * Locks named in `keep` (without the `.lock` suffix) and their `.lock.takeover`
 * files and in-flight `<k>.lock.<hex>.tmp` files are preserved; other temp files
 * are removed.
 */
export async function clearLockDir(
	lockDir: string,
	opts: { keep?: string[] } = {},
): Promise<void> {
	const keep = opts.keep ?? [];
	const keepTmp = keep.map(
		(k) =>
			new RegExp(
				`^${k.replaceAll(/[.*+?^${}()|[\]\\]/g, String.raw`\$&`)}\\.lock\\.[0-9a-f]+\\.tmp$`,
			),
	);
	let entries: string[];
	try {
		entries = await readdir(lockDir);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return;
		throw error;
	}
	await Promise.all(
		entries
			.filter((f) => /\.(lock|tmp|takeover)$/.test(f))
			.filter(
				(f) =>
					!keep.some((k) => f === `${k}.lock` || f === `${k}.lock.takeover`) &&
					!keepTmp.some((re) => re.test(f)),
			)
			.map((f) => rm(join(lockDir, f), { force: true })),
	);
}

/**
 * Runs `fn` under the named lock, polling every 50 ms until it is free.
 * Throws `LockTimeoutError` if the lock is not acquired within `timeoutMs`
 * (default 20 minutes). An error from `fn` wins over a failing release.
 */
export async function withLock<T>(
	lockDir: string,
	name: string,
	fn: () => Promise<T>,
	timeoutMs: number = DEFAULT_TIMEOUT_MS,
): Promise<T> {
	const deadline = performance.now() + timeoutMs;
	let handle = await tryLock(lockDir, name);
	while (handle === null) {
		if (performance.now() >= deadline) {
			throw new LockTimeoutError(
				join(lockDir, `${name}.lock`),
				name,
				timeoutMs,
			);
		}
		await new Promise((resolve) => setTimeout(resolve, POLL_MS));
		handle = await tryLock(lockDir, name);
	}
	let result: T;
	try {
		result = await fn();
	} catch (error) {
		await releaseOrRetire(handle).catch(() => {});
		throw error;
	}
	await releaseOrRetire(handle);
	return result;
}
