import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";
import { createGitRunner, TRUNCATED_MARK } from "./git-runner.js";

const dirs: string[] = [];
afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

const slow = ["-c", "alias.slow=!sleep 5", "slow"];

async function runner() {
	const repo = await makeFixtureRepo({ "a.ts": "x\n" });
	dirs.push(repo.dir);
	return createGitRunner({
		cwd: repo.dir,
		baseSha: repo.baseSha,
		headSha: repo.headSha,
		env: isolatedEnv(),
	});
}

describe("createGitRunner", () => {
	it("rejects with an AbortError when the caller aborts mid-run", async () => {
		const git = await runner();
		const controller = new AbortController();
		const started = Date.now();
		const pending = git.run(slow, { signal: controller.signal });
		setTimeout(() => controller.abort(), 100);
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(Date.now() - started).toBeLessThan(3000);
	});

	it("returns the output followed by the truncation mark when the timeout passes", async () => {
		const git = await runner();
		const out = await git.run(slow, { timeoutMs: 50 });
		expect(out.endsWith(TRUNCATED_MARK)).toBe(true);
	});
});
