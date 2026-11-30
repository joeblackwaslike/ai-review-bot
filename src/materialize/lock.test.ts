import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { tryLock, withLock } from "./lock.js";

let base: string;
let lockDir: string;

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "lock-test-"));
	lockDir = join(base, "locks");
});

afterEach(async () => {
	await rm(base, { recursive: true, force: true });
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("withLock", () => {
	it("serializes two withLock calls on one name", async () => {
		const events: string[] = [];
		const run = (tag: string) =>
			withLock(lockDir, "a", async () => {
				events.push(`${tag}:start`);
				await sleep(120);
				events.push(`${tag}:end`);
			});
		await Promise.all([run("x"), run("y")]);
		expect(events[0]?.endsWith(":start")).toBe(true);
		expect(events[1]).toBe(`${events[0]?.[0]}:end`);
	});

	it("different names do not block each other", async () => {
		const events: string[] = [];
		const run = (name: string) =>
			withLock(lockDir, name, async () => {
				events.push(`${name}:start`);
				await sleep(120);
				events.push(`${name}:end`);
			});
		await Promise.all([run("a"), run("b")]);
		expect(events.slice(0, 2).sort()).toEqual(["a:start", "b:start"]);
	});

	it("throws a clear error when the lock is not acquired in time", async () => {
		const held = await tryLock(lockDir, "a");
		await expect(withLock(lockDir, "a", async () => 1, 120)).rejects.toThrow(
			/timed out/,
		);
		await held?.release();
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
});
