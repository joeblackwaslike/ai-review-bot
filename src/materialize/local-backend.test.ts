import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { localReviewMode, startLocalBackend } from "./local-backend.js";
import { tryLock } from "./lock.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { createWorktree } from "./worktree.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let base: string;
let home: string;
let root: string;
const started: Array<{ stop(): Promise<void> }> = [];

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

beforeEach(async () => {
	base = await mkdtemp(join(tmpdir(), "local-backend-"));
	home = join(base, "home");
	root = join(base, "root");
	await mkdir(home, { recursive: true });
});

afterEach(async () => {
	for (const s of started.splice(0)) await s.stop();
	await rm(base, { recursive: true, force: true });
});

async function start() {
	const backend = await startLocalBackend({ root, home });
	started.push(backend);
	return backend;
}

describe("startLocalBackend", () => {
	it("second start while the first is running throws", async () => {
		await start();
		await expect(startLocalBackend({ root, home })).rejects.toThrow(
			/already running/,
		);
	});

	it("stop releases the lock, is idempotent, and a later start succeeds", async () => {
		const first = await start();
		await first.stop();
		await first.stop();
		await expect(start()).resolves.toBeDefined();
	});

	it("rejects relative root or home", async () => {
		await expect(startLocalBackend({ root: "rel", home })).rejects.toThrow(
			/absolute/,
		);
		await expect(startLocalBackend({ root, home: "rel" })).rejects.toThrow(
			/absolute/,
		);
	});

	it("writes .metadata_never_index and the bot gitconfig", async () => {
		const { env } = await start();
		expect(await exists(join(root, ".metadata_never_index"))).toBe(true);
		expect(await exists(env.GIT_CONFIG_GLOBAL as string)).toBe(true);
	});

	it("ignores the user's ~/.gitconfig", async () => {
		await writeFile(
			join(home, ".gitconfig"),
			"[alias]\n\tzz = status\n[core]\n\teditor = vim\n",
		);
		const { env } = await start();
		await expect(runGit(["zz"], { cwd: base, env })).rejects.toThrow();
		await expect(
			runGit(["config", "--get", "core.editor"], { cwd: base, env }),
		).rejects.toThrow();
		const hooks = await runGit(["config", "--get", "core.hooksPath"], {
			cwd: base,
			env,
		});
		expect(hooks.stdout.toString().trim()).toBe("/dev/null");
	});

	describe("after a crash", () => {
		let origin: Origin;

		beforeEach(async () => {
			origin = await makeOrigin();
		});
		afterEach(async () => {
			await origin.cleanup();
		});

		it("cleans stale state and keeps the new watch lock", async () => {
			const layout = layoutFor(root);
			const env = buildEnv({
				home,
				root,
				extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			});
			const mainSha = await origin.commit({ "a.txt": "a\n" }, "base");
			const ctx = {
				layout,
				env,
				repoId: 7,
				url: origin.url,
				defaultBranch: "main",
			};
			await ensureCache(ctx);
			await fetchPr(ctx, { number: 1, headSha: mainSha, baseSha: mainSha });
			const wt = await createWorktree(ctx, mainSha);
			await rm(wt.path, { recursive: true, force: true });

			const cache = layout.cacheDir(7);
			const gitLocks = [
				join(cache, "index.lock"),
				join(cache, "shallow.lock"),
				join(cache, "worktrees", `wt-${wt.n}`, "index.lock"),
			];
			for (const f of gitLocks) await writeFile(f, "");
			await mkdir(layout.lockDir, { recursive: true });
			await writeFile(join(layout.lockDir, "7.pool.lock"), "999999");
			await writeFile(join(layout.lockDir, "7.pool.lock.ab.tmp"), "x");
			await writeFile(join(layout.lockDir, "x.lock.takeover"), "x");
			await mkdir(join(layout.root, "jobs", "run1"), { recursive: true });
			await writeFile(join(layout.root, "jobs", "run1", "f"), "x");
			await mkdir(layout.tmpDir, { recursive: true });
			await writeFile(join(layout.tmpDir, "leftover"), "x");

			const backend = await start();

			for (const f of gitLocks) expect(await exists(f)).toBe(false);
			expect(await exists(join(cache, "worktrees", `wt-${wt.n}`))).toBe(false);
			expect(await readdir(join(layout.root, "jobs"))).toEqual([]);
			expect(await readdir(layout.tmpDir)).toEqual([]);
			expect(await readdir(layout.lockDir)).toEqual(["watch.lock"]);
			expect(await tryLock(layout.lockDir, "watch")).toBeNull();
			expect(backend.layout.root).toBe(root);
		});
	});
});

describe("localReviewMode", () => {
	it.each([
		["trusted", true, "worktree"],
		["trusted", false, "worktree"],
		["untrusted", true, "vercel"],
		["untrusted", false, "blob-only"],
	] as const)("%s with vercel=%s is %s", (trust, vercel, expected) => {
		expect(localReviewMode(trust, vercel)).toBe(expected);
	});
});
