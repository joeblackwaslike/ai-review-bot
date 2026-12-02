import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import {
	localReviewMode,
	recommendedMacosSettings,
	startLocalBackend,
} from "./local-backend.js";
import { tryLock } from "./lock.js";

vi.mock("./lock.js", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./lock.js")>();
	return { ...actual, tryLock: vi.fn(actual.tryLock) };
});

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
	base = await realpath(await mkdtemp(join(tmpdir(), "local-backend-")));
	home = join(base, "home");
	root = join(base, "root");
	await mkdir(home, { recursive: true });
});

afterEach(async () => {
	for (const s of started.splice(0)) await s.stop();
	await rm(base, { recursive: true, force: true });
});

const MARKER = ".ai-review-bot-root";

async function markRoot() {
	await mkdir(root, { recursive: true });
	await writeFile(join(root, MARKER), "");
}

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
		expect(await tryLock(layoutFor(root).lockDir, "watch")).toBeNull();
	});

	it("takes over a stale watch lock owned by a dead pid", async () => {
		await markRoot();
		await mkdir(join(root, "locks"), { recursive: true });
		await writeFile(join(root, "locks", "watch.lock"), "2147483646:dead");
		await expect(start()).resolves.toBeDefined();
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

	it("rewrites the bot gitconfig with safe settings and mode 0600 on every start", async () => {
		const first = await start();
		const path = first.env.GIT_CONFIG_GLOBAL as string;
		await writeFile(path, "[user]\n\tname = tampered\n");
		await first.stop();
		await start();
		const content = await readFile(path, "utf8");
		expect(content).toContain("hooksPath = /dev/null");
		expect(content).toContain("fsmonitor = false");
		expect(content).toMatch(/\[credential\]\n\thelper =\n/);
		expect(content).toContain("allow = never");
		expect(content).not.toContain("tampered");
		expect((await stat(path)).mode & 0o777).toBe(0o600);
		expect(
			(await readdir(dirname(path))).filter((f) => f !== "gitconfig"),
		).toEqual([]);
	});

	it("ignores the user's ~/.gitconfig", async () => {
		await writeFile(
			join(home, ".gitconfig"),
			"[alias]\n\tzz = status\n[core]\n\teditor = vim\n",
		);
		const { env } = await start();
		await expect(runGit(["zz"], { cwd: base, env })).rejects.toThrow(
			/'zz' is not a git command/,
		);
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
			await markRoot();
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
			await mkdir(join(layout.root, "run"), { recursive: true });
			await writeFile(join(layout.root, "run", "git-credential.sock"), "x");

			const backend = await start();

			for (const f of gitLocks) expect(await exists(f)).toBe(false);
			expect(await exists(join(cache, "worktrees", `wt-${wt.n}`))).toBe(false);
			expect(await readdir(join(layout.root, "jobs"))).toEqual([]);
			expect(await readdir(layout.tmpDir)).toEqual([]);
			expect(await readdir(join(layout.root, "run"))).toEqual([]);
			expect(await readdir(layout.lockDir)).toEqual(["watch.lock"]);
			expect(await tryLock(layout.lockDir, "watch")).toBeNull();
			expect(backend.layout.root).toBe(root);
		});
	});
});

describe("root safety", () => {
	it.each([
		["the filesystem root", () => "/"],
		["the home argument", () => home],
		["the real home directory", () => homedir()],
		["a parent of the real home directory", () => dirname(homedir())],
	])("rejects %s as root", async (_label, pick) => {
		await expect(startLocalBackend({ root: pick(), home })).rejects.toThrow(
			/unsafe root/,
		);
	});

	it("refuses a root with unknown entries and tells the user how to override", async () => {
		await mkdir(root, { recursive: true });
		await writeFile(join(root, "precious.txt"), "x");
		await mkdir(join(root, "jobs"), { recursive: true });
		await writeFile(join(root, "jobs", "keep"), "x");
		const err = await startLocalBackend({ root, home }).catch((e) => e);
		expect(String(err.message)).toContain(`touch ${root}/.ai-review-bot-root`);
		expect(await exists(join(root, "precious.txt"))).toBe(true);
		expect(await exists(join(root, "jobs", "keep"))).toBe(true);
	});

	it("unlinks a symlinked run directory instead of emptying what it points at", async () => {
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		await writeFile(join(outside, "precious"), "keep");
		await mkdir(root, { recursive: true });
		await writeFile(join(root, MARKER), "");
		await symlink(outside, join(root, "run"));

		await start();

		expect(await exists(join(outside, "precious"))).toBe(true);
		expect(await exists(join(root, "run"))).toBe(false);
		await rm(outside, { recursive: true, force: true });
	});

	it("adopts an unmarked root made only of known layout entries", async () => {
		for (const d of [
			"git",
			"wt",
			"meta",
			"locks",
			"jobs",
			"tmp",
			"run",
			"uv-cache",
		]) {
			await mkdir(join(root, d), { recursive: true });
		}
		await writeFile(join(root, ".metadata_never_index"), "");
		await start();
		expect(await exists(join(root, MARKER))).toBe(true);
	});

	it("adopts an unmarked root that holds a bot cache", async () => {
		await mkdir(join(root, "git"), { recursive: true });
		await runGit(["init", "-q", "--bare", join(root, "git", "7.git")], {
			env: buildEnv({
				home,
				root,
				extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			}),
		});
		await mkdir(join(root, "jobs"), { recursive: true });
		await start();
		expect(await exists(join(root, MARKER))).toBe(true);
	});

	it("refuses an unmarked root of known names without bot-specific evidence", async () => {
		await mkdir(join(root, "jobs"), { recursive: true });
		await mkdir(join(root, "tmp"), { recursive: true });
		await writeFile(join(root, "jobs", "valuable"), "x");
		await expect(startLocalBackend({ root, home })).rejects.toThrow(
			/touch .*\.ai-review-bot-root/,
		);
		expect(await exists(join(root, "jobs", "valuable"))).toBe(true);
		expect(await exists(join(root, MARKER))).toBe(false);
	});

	it("refuses a symlinked root that resolves to the home, before any write", async () => {
		const fakeHome = join(base, "fakehome");
		await mkdir(join(fakeHome, "jobs"), { recursive: true });
		await writeFile(join(fakeHome, "jobs", "valuable"), "x");
		const link = join(base, "link");
		await symlink(fakeHome, link);
		await expect(
			startLocalBackend({ root: link, home: fakeHome }),
		).rejects.toThrow(/unsafe root/);
		expect(await readdir(fakeHome)).toEqual(["jobs"]);
		expect(await exists(join(fakeHome, "jobs", "valuable"))).toBe(true);
	});

	it("refuses a symlinked root that resolves to an ancestor of the home", async () => {
		await writeFile(join(base, "keep.txt"), "x");
		const link = join(base, "ancestor-link");
		await symlink(base, link);
		await expect(startLocalBackend({ root: link, home })).rejects.toThrow(
			/unsafe root/,
		);
		expect(await exists(join(base, "keep.txt"))).toBe(true);
		expect(await exists(join(base, MARKER))).toBe(false);
	});

	it("creates a new root under a symlinked parent at its canonical location", async () => {
		const real = join(base, "real-parent");
		await mkdir(real);
		const link = join(base, "parent-link");
		await symlink(real, link);
		const backend = await startLocalBackend({
			root: join(link, "newroot"),
			home,
		});
		started.push(backend);
		expect(await realpath(backend.layout.root)).toBe(
			join(await realpath(real), "newroot"),
		);
		expect(backend.layout.root).toBe(join(await realpath(real), "newroot"));
	});

	it("creates the marker on a new root and on an empty existing root", async () => {
		const first = await start();
		expect(await exists(join(root, MARKER))).toBe(true);
		await first.stop();
		await rm(root, { recursive: true });
		await mkdir(root);
		await start();
		expect(await exists(join(root, MARKER))).toBe(true);
	});

	it("accepts a marked non-empty root and normalizes the path", async () => {
		await markRoot();
		await mkdir(join(root, "jobs", "run1"), { recursive: true });
		const backend = await startLocalBackend({
			root: join(root, "x", ".."),
			home,
		});
		started.push(backend);
		expect(backend.layout.root).toBe(root);
		expect(await readdir(join(root, "jobs"))).toEqual([]);
	});
});

describe("PATH", () => {
	afterEach(() => {
		vi.unstubAllEnvs();
	});

	it("keeps only absolute entries", async () => {
		vi.stubEnv("PATH", `.::rel/bin:/usr/bin:/bin`);
		const { env } = await start();
		expect(env.PATH).toBe("/usr/bin:/bin");
	});

	it("throws when no absolute entry remains", async () => {
		vi.stubEnv("PATH", ".::rel");
		await expect(startLocalBackend({ root, home })).rejects.toThrow(/PATH/);
	});
});

describe("cleanup failures and lock release", () => {
	const env = () =>
		buildEnv({
			home,
			root,
			extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		});

	async function bareCache(name: string): Promise<string> {
		await markRoot();
		const cache = join(root, "git", name);
		await mkdir(join(root, "git"), { recursive: true });
		await runGit(["init", "-q", "--bare", cache], { env: env() });
		return cache;
	}

	it("removes git lock files under refs and objects/info, skipping symlinks and directories", async () => {
		const cache = await bareCache("9.git");
		const outside = join(base, "outside.lock");
		await writeFile(outside, "x");
		await mkdir(join(cache, "refs", "pull", "1"), { recursive: true });
		await mkdir(join(cache, "refs", "heads", "dir.lock"), { recursive: true });
		await writeFile(join(cache, "refs", "heads", "dir.lock", "x.lock"), "");
		await mkdir(join(cache, "objects", "info"), { recursive: true });
		const files = [
			join(cache, "shallow.lock"),
			join(cache, "refs", "pull", "1", "head.lock"),
			join(cache, "objects", "info", "commit-graph.lock"),
		];
		for (const f of files) await writeFile(f, "");
		await symlink(outside, join(cache, "refs", "sym.lock"));
		await start();
		for (const f of files) expect(await exists(f)).toBe(false);
		expect(await exists(join(cache, "refs", "heads", "dir.lock"))).toBe(true);
		expect(
			await exists(join(cache, "refs", "heads", "dir.lock", "x.lock")),
		).toBe(true);
		expect(await exists(outside)).toBe(true);
	});

	it("removes stale git locks from every cache area except object fan-out dirs", async () => {
		const cache = await bareCache("3.git");
		const spots = [
			cache,
			join(cache, "objects", "pack"),
			join(cache, "objects", "info"),
			join(cache, "logs", "refs", "heads"),
			join(cache, "refs", "pull", "1"),
		];
		const locks = [
			join(cache, "HEAD.lock"),
			join(cache, "config.lock"),
			join(cache, "packed-refs.lock"),
			join(cache, "shallow.lock"),
			join(cache, "objects", "pack", "x.lock"),
			join(cache, "logs", "refs", "heads", "x.lock"),
		];
		const keep = spots.map((d) => join(d, "keep.txt"));
		for (const d of spots) await mkdir(d, { recursive: true });
		for (const f of [...locks, ...keep]) await writeFile(f, "x");
		await start();
		for (const f of locks) expect(await exists(f)).toBe(false);
		for (const f of keep) expect(await exists(f)).toBe(true);
	});

	it("starts after the bot gitconfig is replaced with a malformed file", async () => {
		await bareCache("4.git");
		const first = await start();
		const config = first.env.GIT_CONFIG_GLOBAL as string;
		await first.stop();
		await writeFile(config, "[broken\n");
		await expect(start()).resolves.toBeDefined();
		expect(await readFile(config, "utf8")).toContain("hooksPath");
	});

	it("cleans every cache, fails closed naming the bad one, and releases the lock", async () => {
		await markRoot();
		const good = await bareCache("1.git");
		await mkdir(join(root, "git", "bad.git"), { recursive: true });
		await writeFile(join(good, "index.lock"), "");
		await mkdir(join(root, "jobs", "run1"), { recursive: true });
		await expect(startLocalBackend({ root, home })).rejects.toThrow(/bad\.git/);
		expect(await exists(join(good, "index.lock"))).toBe(false);
		expect(await readdir(join(root, "jobs"))).toEqual([]);
		expect(await readdir(join(root, "locks"))).toEqual([]);
		await rm(join(root, "git", "bad.git"), { recursive: true });
		await expect(start()).resolves.toBeDefined();
	});

	it("attaches a release failure to the startup error", async () => {
		await markRoot();
		await mkdir(join(root, "git", "bad.git"), { recursive: true });
		const real = vi.mocked(tryLock).getMockImplementation();
		vi.mocked(tryLock).mockImplementationOnce(async (dir, name) => {
			const handle = await (real as typeof tryLock)(dir, name);
			return {
				async release() {
					throw new Error("release boom");
				},
				retire() {
					handle?.retire();
				},
			};
		});
		const err = await startLocalBackend({ root, home }).catch((e) => e);
		expect(String(err.message)).toMatch(/bad\.git/);
		expect(String(err.message)).toMatch(/release boom/);
		expect(String(err.message)).toMatch(/watch\.lock will be taken over/);
		await rm(join(root, "git", "bad.git"), { recursive: true });
		await expect(start()).resolves.toBeDefined();
	});

	it("retries stop after a failing release", async () => {
		const real = vi.mocked(tryLock).getMockImplementation();
		let calls = 0;
		vi.mocked(tryLock).mockImplementationOnce(async (dir, name) => {
			const handle = await (real as typeof tryLock)(dir, name);
			return {
				async release() {
					calls += 1;
					if (calls === 1) throw new Error("release boom");
					await handle?.release();
				},
				retire() {
					handle?.retire();
				},
			};
		});
		const backend = await startLocalBackend({ root, home });
		await expect(backend.stop()).rejects.toThrow(/release boom/);
		await backend.stop();
		await backend.stop();
		expect(calls).toBe(2);
		await expect(start()).resolves.toBeDefined();
	});
});

describe("recommendedMacosSettings", () => {
	it("single-quotes the path in the tmutil line", () => {
		const lines = recommendedMacosSettings("/data/my root/it's");
		expect(lines[0]).toBe("tmutil addexclusion '/data/my root/it'\\''s'");
	});

	it("names the root and does not mention Spotlight", () => {
		const lines = recommendedMacosSettings("/data/root");
		expect(
			lines.some((l) => l.includes("tmutil addexclusion '/data/root'")),
		).toBe(true);
		expect(lines.join("\n")).not.toMatch(/spotlight/i);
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
