import { spawn, spawnSync } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	clearLockDir,
	LockTimeoutError,
	releaseOrRetire,
	tryLock,
	withLock,
} from "./lock.js";

let base: string;
let lockDir: string;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "lock-test-"));
	lockDir = join(base, "locks");
});

afterEach(async () => {
	vi.restoreAllMocks();
	await rm(base, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((r) => {
		resolve = r;
	});
	return { promise, resolve };
}

describe("withLock", () => {
	it("serializes two withLock calls on one name", async () => {
		const events: string[] = [];
		const gate = deferred();
		const first = withLock(lockDir, "a", async () => {
			events.push("x:start");
			await gate.promise;
			events.push("x:end");
		});
		while (!events.includes("x:start")) await sleep(5);
		const second = withLock(lockDir, "a", async () => {
			events.push("y:start");
			events.push("y:end");
		});
		await sleep(250);
		expect(events).toEqual(["x:start"]);
		gate.resolve();
		await Promise.all([first, second]);
		expect(events).toEqual(["x:start", "x:end", "y:start", "y:end"]);
	});

	it("different names do not block each other", async () => {
		const started: string[] = [];
		const bothStarted = deferred();
		const run = (name: string) =>
			withLock(lockDir, name, async () => {
				started.push(name);
				if (started.length === 2) bothStarted.resolve();
				await bothStarted.promise;
			});
		await Promise.all([run("a"), run("b")]);
		expect([...started].sort()).toEqual(["a", "b"]);
	});

	it("throws a clear error when the lock is not acquired in time", async () => {
		const held = await tryLock(lockDir, "a");
		await expect(withLock(lockDir, "a", async () => 1, 120)).rejects.toThrow(
			/timed out/,
		);
		await held?.release();
	});

	it("measures the timeout on a clock that wall-clock jumps cannot move", async () => {
		const held = await tryLock(lockDir, "a");
		const realNow = Date.now();
		vi.spyOn(Date, "now")
			.mockReturnValueOnce(realNow)
			.mockReturnValue(realNow + 10 ** 9);
		const waiting = withLock(lockDir, "a", async () => "ran", 5000);
		await sleep(150);
		await held?.release();
		await expect(waiting).resolves.toBe("ran");
	});

	it("throws a LockTimeoutError carrying the path and name", async () => {
		const held = await tryLock(lockDir, "a");
		const err = await withLock(lockDir, "a", async () => 1, 100).catch(
			(e: unknown) => e,
		);
		expect(err).toBeInstanceOf(LockTimeoutError);
		expect((err as LockTimeoutError).name).toBe("LockTimeoutError");
		expect((err as LockTimeoutError).lockName).toBe("a");
		expect((err as LockTimeoutError).path).toBe(join(lockDir, "a.lock"));
		await held?.release();
	});

	it("rethrows fn's error when release also fails", async () => {
		const path = join(lockDir, "a.lock");
		await expect(
			withLock(lockDir, "a", async () => {
				await rm(path);
				await mkdir(path);
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
	});

	it("propagates the release error when fn succeeded", async () => {
		const path = join(lockDir, "a.lock");
		await expect(
			withLock(lockDir, "a", async () => {
				await rm(path);
				await mkdir(path);
				return 1;
			}),
		).rejects.toThrow(/EISDIR/);
	});

	it("releases the lock when fn throws", async () => {
		await expect(
			withLock(lockDir, "a", async () => {
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");
		const handle = await tryLock(lockDir, "a");
		expect(handle).not.toBeNull();
		await handle?.release();
	});
});

describe("release", () => {
	it("warns and leaves the file alone when another owner took the lock", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const path = join(lockDir, "a.lock");
		const held = await tryLock(lockDir, "a");
		await writeFile(path, "999999:someone-else");

		await held?.release();

		expect(warn).toHaveBeenCalledWith(
			"lock was taken over before release",
			expect.objectContaining({ path, current: "999999:someone-else" }),
		);
		expect(await readFile(path, "utf8")).toBe("999999:someone-else");
	});

	it("stays silent on a normal release and when the lock file is already gone", async () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const normal = await tryLock(lockDir, "a");
		await normal?.release();
		const vanished = await tryLock(lockDir, "b");
		await rm(join(lockDir, "b.lock"));
		await vanished?.release();
		expect(warn).not.toHaveBeenCalled();
	});
});

describe("tryLock", () => {
	it("returns null while held and a handle after release", async () => {
		const first = await tryLock(lockDir, "a");
		expect(first).not.toBeNull();
		expect(await tryLock(lockDir, "a")).toBeNull();
		await first?.release();
		const second = await tryLock(lockDir, "a");
		expect(second).not.toBeNull();
		await second?.release();
	});

	it("takes over a lock file whose pid is dead", async () => {
		const child = spawnSync(process.execPath, ["-e", "0"]);
		const seed = await tryLock(lockDir, "seed");
		await seed?.release();
		await writeFile(join(lockDir, "a.lock"), String(child.pid));
		const handle = await tryLock(lockDir, "a");
		expect(handle).not.toBeNull();
		expect(
			(await readFile(join(lockDir, "a.lock"), "utf8")).startsWith(
				`${process.pid}:`,
			),
		).toBe(true);
		await handle?.release();
	});

	it("lets exactly one of 5 concurrent tryLock calls take over a dead pid", async () => {
		const child = spawnSync(process.execPath, ["-e", "0"]);
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), String(child.pid));
		const results = await Promise.all(
			Array.from({ length: 5 }, () => tryLock(lockDir, "a")),
		);
		expect(results.filter((r) => r !== null)).toHaveLength(1);
	});

	it.each([
		["empty", ""],
		["garbage", "not-a-pid"],
	])("recovers an %s lock file", async (_label, content) => {
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), content);
		const handle = await tryLock(lockDir, "a");
		expect(handle).not.toBeNull();
		await handle?.release();
	});

	it("release by a stale handle does not delete a newer holder's lock", async () => {
		const first = await tryLock(lockDir, "a");
		await first?.release();
		const second = await tryLock(lockDir, "a");
		await first?.release();
		expect(await tryLock(lockDir, "a")).toBeNull();
		await second?.release();
	});

	it("does not delete a lock file now owned by another pid", async () => {
		const handle = await tryLock(lockDir, "a");
		await writeFile(join(lockDir, "a.lock"), String(process.ppid));
		await handle?.release();
		expect(await readFile(join(lockDir, "a.lock"), "utf8")).toBe(
			String(process.ppid),
		);
	});

	it.each([
		[
			"ESRCH",
			() => Object.assign(new Error("no such process"), { code: "ESRCH" }),
			true,
		],
		[
			"EPERM",
			() => Object.assign(new Error("not permitted"), { code: "EPERM" }),
			false,
		],
		["a RangeError", () => new RangeError("pid out of range"), true],
	])("treats a kill() failure of %s correctly", async (_label, makeErr, takenOver) => {
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), "999999:tok");
		vi.spyOn(process, "kill").mockImplementation(() => {
			throw makeErr();
		});
		const handle = await tryLock(lockDir, "a");
		expect(handle !== null).toBe(takenOver);
		vi.restoreAllMocks();
		await handle?.release();
	});

	it("treats a lock file naming this pid with an unknown token as stale", async () => {
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), `${process.pid}:deadbeef`);
		const handle = await tryLock(lockDir, "a");
		expect(handle).not.toBeNull();
		await handle?.release();
	});

	it("keeps a lock held by this process live", async () => {
		const first = await tryLock(lockDir, "a");
		expect(await tryLock(lockDir, "a")).toBeNull();
		await first?.release();
	});

	it("removes a takeover guard older than 5 s so the next tryLock succeeds", async () => {
		const child = spawnSync(process.execPath, ["-e", "0"]);
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), String(child.pid));
		const guard = join(lockDir, "a.lock.takeover");
		await writeFile(guard, "");
		const old = new Date(Date.now() - 10_000);
		await utimes(guard, old, old);
		expect(await tryLock(lockDir, "a")).toBeNull();
		await expect(stat(guard)).rejects.toThrow();
		const handle = await tryLock(lockDir, "a");
		expect(handle).not.toBeNull();
		await handle?.release();
	});

	it("keeps an old takeover guard whose owner is a live pid", async () => {
		const dead = spawnSync(process.execPath, ["-e", "0"]);
		const holder = spawn("sleep", ["30"], { stdio: "ignore" });
		try {
			await mkdir(lockDir, { recursive: true });
			await writeFile(join(lockDir, "a.lock"), String(dead.pid));
			const guard = join(lockDir, "a.lock.takeover");
			await writeFile(guard, `${holder.pid}:tok`);
			const old = new Date(Date.now() - 10_000);
			await utimes(guard, old, old);
			expect(await tryLock(lockDir, "a")).toBeNull();
			await expect(stat(guard)).resolves.toBeDefined();
		} finally {
			holder.kill("SIGKILL");
		}
	});

	it("removes a fresh takeover guard whose owner is dead", async () => {
		const dead = spawnSync(process.execPath, ["-e", "0"]);
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), String(dead.pid));
		const guard = join(lockDir, "a.lock.takeover");
		await writeFile(guard, `${dead.pid}:tok`);
		expect(await tryLock(lockDir, "a")).toBeNull();
		await expect(stat(guard)).rejects.toThrow();
		const handle = await tryLock(lockDir, "a");
		expect(handle).not.toBeNull();
		await handle?.release();
	});

	it("treats a token-less guard naming a live pid as unowned and age-gated", async () => {
		const dead = spawnSync(process.execPath, ["-e", "0"]);
		const holder = spawn("sleep", ["30"], { stdio: "ignore" });
		try {
			await mkdir(lockDir, { recursive: true });
			await writeFile(join(lockDir, "a.lock"), String(dead.pid));
			const guard = join(lockDir, "a.lock.takeover");
			await writeFile(guard, String(holder.pid));
			const old = new Date(Date.now() - 10_000);
			await utimes(guard, old, old);
			expect(await tryLock(lockDir, "a")).toBeNull();
			await expect(stat(guard)).rejects.toThrow();
		} finally {
			holder.kill("SIGKILL");
		}
	});

	it("keeps a fresh takeover guard", async () => {
		const child = spawnSync(process.execPath, ["-e", "0"]);
		await mkdir(lockDir, { recursive: true });
		await writeFile(join(lockDir, "a.lock"), String(child.pid));
		const guard = join(lockDir, "a.lock.takeover");
		await writeFile(guard, "");
		expect(await tryLock(lockDir, "a")).toBeNull();
		expect(await tryLock(lockDir, "a")).toBeNull();
		await expect(stat(guard)).resolves.toBeDefined();
	});

	it("is blocked by a live holder in another process until it dies", async () => {
		const holder = spawn("sleep", ["30"], { stdio: "ignore" });
		try {
			await mkdir(lockDir, { recursive: true });
			await writeFile(join(lockDir, "a.lock"), `${holder.pid}:tok`);
			expect(await tryLock(lockDir, "a")).toBeNull();
			const exited = new Promise((resolve) => holder.once("exit", resolve));
			holder.kill("SIGKILL");
			await exited;
			const handle = await tryLock(lockDir, "a");
			expect(handle).not.toBeNull();
			await handle?.release();
		} finally {
			holder.kill("SIGKILL");
		}
	});

	it.each([
		"",
		".",
		"..",
		"../x",
		"a/b",
		"a b",
		"a\u0000b",
	])("rejects the invalid lock name %j", async (name) => {
		await expect(tryLock(lockDir, name)).rejects.toThrow(/invalid lock name/);
	});
});

const isRoot = process.getuid?.() === 0;

describe.skipIf(isRoot)(
	"release (read-only lock dir needs a non-root user)",
	() => {
		it("withLock retires a lock whose release keeps failing so a later tryLock takes it over", async () => {
			await mkdir(lockDir, { recursive: true });
			await expect(
				withLock(lockDir, "w", async () => {
					await chmod(lockDir, 0o500);
					return "done";
				}),
			).rejects.toThrow();
			await chmod(lockDir, 0o700);
			const again = await tryLock(lockDir, "w");
			expect(again).not.toBeNull();
			await again?.release();
		});

		it("withLock surfaces the fn error, not the release error", async () => {
			await mkdir(lockDir, { recursive: true });
			await expect(
				withLock(lockDir, "w2", async () => {
					await chmod(lockDir, 0o500);
					throw new Error("fn failed");
				}),
			).rejects.toThrow("fn failed");
			await chmod(lockDir, 0o700);
			expect(await tryLock(lockDir, "w2")).not.toBeNull();
		});

		it("releaseOrRetire retires the owner when release keeps failing", async () => {
			await mkdir(lockDir, { recursive: true });
			const handle = await tryLock(lockDir, "r2");
			if (handle === null) throw new Error("expected a lock");
			await chmod(lockDir, 0o500);
			await expect(releaseOrRetire(handle)).rejects.toThrow();
			await chmod(lockDir, 0o700);
			const again = await tryLock(lockDir, "r2");
			expect(again).not.toBeNull();
			await again?.release();
		});

		it("a failed release keeps the lock held in-process until a retry succeeds", async () => {
			await mkdir(lockDir, { recursive: true });
			const handle = await tryLock(lockDir, "r");
			await chmod(lockDir, 0o500);
			try {
				await expect(handle?.release()).rejects.toThrow();
			} finally {
				await chmod(lockDir, 0o700);
			}
			expect(await tryLock(lockDir, "r")).toBeNull();
			await handle?.release();
			const again = await tryLock(lockDir, "r");
			expect(again).not.toBeNull();
			await again?.release();
		});
	},
);

describe("clearLockDir", () => {
	it("removes lock, tmp and takeover files and leaves others", async () => {
		await mkdir(lockDir, { recursive: true });
		for (const f of [
			"a.lock",
			"a.lock.abc.tmp",
			"a.lock.takeover",
			"keep.txt",
		]) {
			await writeFile(join(lockDir, f), "x");
		}
		await clearLockDir(lockDir);
		expect(await readdir(lockDir)).toEqual(["keep.txt"]);
	});

	it("preserves exactly the lock and takeover files named in keep", async () => {
		await mkdir(lockDir, { recursive: true });
		for (const f of [
			"watch.lock",
			"watch.lock.takeover",
			"watch.lock.xyz.tmp",
			"watcher.lock",
			"a.lock",
		]) {
			await writeFile(join(lockDir, f), "x");
		}
		await clearLockDir(lockDir, { keep: ["watch"] });
		expect((await readdir(lockDir)).sort()).toEqual([
			"watch.lock",
			"watch.lock.takeover",
		]);
	});

	it("keeps in-flight temp files of kept names but removes unrelated ones", async () => {
		await mkdir(lockDir, { recursive: true });
		for (const f of [
			"watch.lock.0a1b2c.tmp",
			"watch.lock.zzz.tmp",
			"other.lock.0a1b2c.tmp",
		]) {
			await writeFile(join(lockDir, f), "x");
		}
		await clearLockDir(lockDir, { keep: ["watch"] });
		expect(await readdir(lockDir)).toEqual(["watch.lock.0a1b2c.tmp"]);
	});

	it("does not touch a live foreign lock named in keep", async () => {
		const handle = await tryLock(lockDir, "watch");
		expect(handle).not.toBeNull();
		await clearLockDir(lockDir, { keep: ["watch"] });
		expect(await tryLock(lockDir, "watch")).toBeNull();
		await handle?.release();
	});

	it("is fine when the directory does not exist", async () => {
		await expect(clearLockDir(join(base, "missing"))).resolves.toBeUndefined();
	});
});
