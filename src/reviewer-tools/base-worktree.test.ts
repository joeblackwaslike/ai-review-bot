import { existsSync } from "node:fs";
import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createBaseWorktree } from "./base-worktree.js";

function deferred<T>() {
	let resolve!: (v: T) => void;
	let reject!: (e: unknown) => void;
	const promise = new Promise<T>((res, rej) => {
		resolve = res;
		reject = rej;
	});
	return { promise, resolve, reject };
}

describe("createBaseWorktree", () => {
	let dir: string;
	let markerPath: string;

	beforeEach(async () => {
		dir = await mkdtemp(join(tmpdir(), "base-wt-"));
		markerPath = join(dir, "base.ready");
	});

	afterEach(async () => {
		vi.useRealTimers();
		await rm(dir, { recursive: true, force: true });
	});

	it("resolves for two instances racing to write the same marker", async () => {
		const a = createBaseWorktree({ build: async () => dir, markerPath });
		const b = createBaseWorktree({ build: async () => dir, markerPath });
		expect(await Promise.all([a.get(), b.get()])).toEqual([dir, dir]);
		expect(await readFile(markerPath, "utf8")).toBe(dir);
	});

	it("removes its temp file when the marker rename fails", async () => {
		await mkdir(join(markerPath, "occupied"), { recursive: true });
		const wt = createBaseWorktree({ build: async () => dir, markerPath });
		await expect(wt.get()).rejects.toThrow();
		expect(
			(await readdir(dir)).filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	});

	it("runs build once for concurrent get calls", async () => {
		const gate = deferred<string>();
		const build = vi.fn(() => gate.promise);
		const wt = createBaseWorktree({ build, markerPath, waitMs: 1000 });
		const both = Promise.all([wt.get(), wt.get()]);
		gate.resolve(dir);
		expect(await both).toEqual([dir, dir]);
		expect(build).toHaveBeenCalledTimes(1);
	});

	it("returns warming_up when the wait elapses and keeps building", async () => {
		vi.useFakeTimers();
		const gate = deferred<string>();
		const build = vi.fn(() => gate.promise);
		const wt = createBaseWorktree({ build, markerPath, waitMs: 20_000 });
		const first = wt.get();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await first).toBe("warming_up");
		expect(existsSync(markerPath)).toBe(false);
		gate.resolve(dir);
		expect(await wt.get()).toBe(dir);
		expect(build).toHaveBeenCalledTimes(1);
	});

	it("has written the marker with the root path when get resolves the root", async () => {
		const wt = createBaseWorktree({
			build: async () => dir,
			markerPath,
			waitMs: 1000,
		});
		expect(await wt.get()).toBe(dir);
		expect(await readFile(markerPath, "utf8")).toBe(dir);
		expect(
			(await readdir(dir)).filter((name) => name.endsWith(".tmp")),
		).toEqual([]);
	});

	it("rejects without returning the root when the marker write fails, then rebuilds on the next get", async () => {
		const blocker = join(dir, "blocker");
		await writeFile(blocker, "");
		const blockedMarker = join(blocker, "base.ready");
		const build = vi.fn(async () => dir);
		const wt = createBaseWorktree({
			build,
			markerPath: blockedMarker,
			waitMs: 1000,
		});
		await expect(wt.get()).rejects.toThrow();
		expect(build).toHaveBeenCalledTimes(1);
		await rm(blocker);
		expect(await wt.get()).toBe(dir);
		expect(build).toHaveBeenCalledTimes(2);
		expect(await readFile(blockedMarker, "utf8")).toBe(dir);
	});

	it("rejects when build fails and retries with a fresh build on the next get", async () => {
		const build = vi
			.fn<() => Promise<string>>()
			.mockRejectedValueOnce(new Error("clone failed"))
			.mockResolvedValueOnce(dir);
		const wt = createBaseWorktree({ build, markerPath, waitMs: 1000 });
		await expect(wt.get()).rejects.toThrow("clone failed");
		expect(existsSync(markerPath)).toBe(false);
		expect(await wt.get()).toBe(dir);
		expect(build).toHaveBeenCalledTimes(2);
	});

	it("starts a fresh build on the next get when a build that outlived its wait fails", async () => {
		vi.useFakeTimers();
		const gate = deferred<string>();
		const build = vi
			.fn<() => Promise<string>>()
			.mockReturnValueOnce(gate.promise)
			.mockResolvedValueOnce(dir);
		const wt = createBaseWorktree({ build, markerPath, waitMs: 20_000 });
		const first = wt.get();
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await first).toBe("warming_up");
		await vi.waitFor(() => expect(build).toHaveBeenCalledTimes(1));
		gate.reject(new Error("late failure"));
		await vi.advanceTimersByTimeAsync(0);
		expect(await wt.get()).toBe(dir);
		expect(build).toHaveBeenCalledTimes(2);
	});

	it("reports a build failure no caller observed through onBuildError", async () => {
		vi.useFakeTimers();
		const gate = deferred<string>();
		const started = deferred<void>();
		const onBuildError = vi.fn();
		const wt = createBaseWorktree({
			build: () => {
				started.resolve();
				return gate.promise;
			},
			markerPath,
			waitMs: 20_000,
			onBuildError,
		});
		const first = wt.get();
		await started.promise;
		await vi.advanceTimersByTimeAsync(20_000);
		expect(await first).toBe("warming_up");
		const error = new Error("late failure");
		gate.reject(error);
		await vi.advanceTimersByTimeAsync(0);
		expect(onBuildError).toHaveBeenCalledExactlyOnceWith(error);
	});

	it("does not let a throwing onBuildError escape as an unhandled rejection", async () => {
		vi.useFakeTimers();
		const gate = deferred<string>();
		const started = deferred<void>();
		const unhandled = vi.fn();
		process.on("unhandledRejection", unhandled);
		const wt = createBaseWorktree({
			build: () => {
				started.resolve();
				return gate.promise;
			},
			markerPath,
			waitMs: 20_000,
			onBuildError: () => {
				throw new Error("hook failed");
			},
		});
		const first = wt.get();
		await started.promise;
		await vi.advanceTimersByTimeAsync(20_000);
		await first;
		gate.reject(new Error("late failure"));
		vi.useRealTimers();
		await new Promise((resolve) => setTimeout(resolve, 20));
		process.off("unhandledRejection", unhandled);
		expect(unhandled).not.toHaveBeenCalled();
	});

	it("does not call onBuildError when a caller awaited the failing build", async () => {
		const onBuildError = vi.fn();
		const wt = createBaseWorktree({
			build: async () => {
				throw new Error("clone failed");
			},
			markerPath,
			waitMs: 1000,
			onBuildError,
		});
		await expect(wt.get()).rejects.toThrow("clone failed");
		await new Promise((resolve) => setImmediate(resolve));
		expect(onBuildError).not.toHaveBeenCalled();
	});

	it("reuses a marker from a previous process when its root still exists", async () => {
		const root = join(dir, "root");
		await mkdir(root);
		await writeFile(markerPath, root);
		const build = vi.fn(async () => dir);
		const wt = createBaseWorktree({ build, markerPath, waitMs: 1000 });
		expect(await wt.get()).toBe(root);
		expect(build).not.toHaveBeenCalled();
	});

	it("rebuilds when the marker points at a root that no longer exists", async () => {
		await writeFile(markerPath, join(dir, "gone"));
		const build = vi.fn(async () => dir);
		const wt = createBaseWorktree({ build, markerPath, waitMs: 1000 });
		expect(await wt.get()).toBe(dir);
		expect(build).toHaveBeenCalledTimes(1);
	});

	it("leaves no pending timer after get resolves", async () => {
		vi.useFakeTimers();
		const wt = createBaseWorktree({
			build: async () => dir,
			markerPath,
			waitMs: 20_000,
		});
		expect(await wt.get()).toBe(dir);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("defaults the wait to 20 seconds", async () => {
		vi.useFakeTimers();
		const wt = createBaseWorktree({
			build: () => new Promise<string>(() => {}),
			markerPath,
		});
		let settled = false;
		const p = wt.get().then((v) => {
			settled = true;
			return v;
		});
		await vi.advanceTimersByTimeAsync(19_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		expect(await p).toBe("warming_up");
	});
});
