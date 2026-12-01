import { execFile } from "node:child_process";
import { readlink, rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";
import { gitShowReader } from "./git-show-reader.js";

const run = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

describe("makeFixtureRepo", () => {
	it("builds distinct base and head commits with the second-commit changes", async () => {
		const repo = await makeFixtureRepo(
			{ "a.ts": "one\n", "gone.ts": "x\n" },
			{
				symlinks: { "link.ts": "a.ts" },
				second: { "a.ts": "two\n", "gone.ts": null },
			},
		);
		dirs.push(repo.dir);
		expect(repo.baseSha).not.toBe(repo.headSha);
		const show = (ref: string, p: string) =>
			run("git", ["show", `${ref}:${p}`], { cwd: repo.dir });
		expect((await show(repo.baseSha, "a.ts")).stdout).toBe("one\n");
		expect((await show(repo.headSha, "a.ts")).stdout).toBe("two\n");
		await expect(show(repo.headSha, "gone.ts")).rejects.toThrow();
		expect(await readlink(join(repo.dir, "link.ts"))).toBe("a.ts");
	});

	it("ignores inherited GIT_DIR, GIT_INDEX_FILE and GIT_WORK_TREE", async () => {
		vi.stubEnv("GIT_DIR", "/nonexistent/.git");
		vi.stubEnv("GIT_INDEX_FILE", "/nonexistent/index");
		vi.stubEnv("GIT_WORK_TREE", "/nonexistent");
		const repo = await makeFixtureRepo({ "a.ts": "x\n" });
		dirs.push(repo.dir);
		vi.unstubAllEnvs();
		const { stdout } = await run("git", ["rev-list", "--count", "HEAD"], {
			cwd: repo.dir,
		});
		expect(stdout.trim()).toBe("2");
	});

	it("keeps the blob reader working with GIT_DIR and GIT_INDEX_FILE pointing nowhere", async () => {
		const repo = await makeFixtureRepo({ "a.ts": "x\n" });
		dirs.push(repo.dir);
		vi.stubEnv("GIT_DIR", "/nonexistent/.git");
		vi.stubEnv("GIT_INDEX_FILE", "/nonexistent/index");
		const result = await gitShowReader(repo.dir, repo).read("head", "a.ts");
		expect(result).toMatchObject({ kind: "text", text: "x\n" });
	});

	it("replaces a symlink with a regular file when the second commit rewrites its path", async () => {
		const repo = await makeFixtureRepo(
			{ "real.ts": "real\n" },
			{ symlinks: { "link.ts": "real.ts" }, second: { "link.ts": "new\n" } },
		);
		dirs.push(repo.dir);
		const result = await gitShowReader(repo.dir, repo).read("head", "link.ts");
		expect(result).toMatchObject({ kind: "text", text: "new\n" });
		const real = await gitShowReader(repo.dir, repo).read("head", "real.ts");
		expect(real).toMatchObject({ kind: "text", text: "real\n" });
	});

	it("isolates git from a global config pointed at by GIT_CONFIG_GLOBAL", () => {
		vi.stubEnv("GIT_CONFIG_GLOBAL", "/some/user/gitconfig");
		expect(isolatedEnv().GIT_CONFIG_GLOBAL).toBe("/dev/null");
		expect(isolatedEnv().GIT_CONFIG_NOSYSTEM).toBe("1");
	});
});
