import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { toolEnvForCheckout } from "./checkout-env.js";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";

describe("toolEnvForCheckout", () => {
	it("marks the workspace untrusted because the checkout holds untrusted PR code", () => {
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		expect(env.ws.trusted).toBe(false);
	});

	it("logs each tool error code so a replay run records why calls failed", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		env.onToolError?.({ tool: "read_file", error: "tool_failed", detail: "x" });
		expect(log).toHaveBeenCalledWith("tool_error", {
			tool: "read_file",
			error: "tool_failed",
			detail: "x",
		});
	});

	it("builds the base-side worktree and reads blobs with the git env it was given", async () => {
		const repo = await makeFixtureRepo({ "a.txt": "x\n" });
		const trace = join(repo.dir, "..", `trace-${Date.now()}`);
		const { env, dispose } = toolEnvForCheckout(
			{
				path: repo.dir,
				baseSha: repo.baseSha,
				headSha: repo.headSha,
				gitEnv: { ...isolatedEnv(), GIT_TRACE: trace },
			},
			[],
		);

		await env.blobs.read("head", "a.txt");
		expect(await readFile(trace, "utf8")).toContain("cat-file");
		await rm(trace);

		await env.ws.baseRoot();
		expect(await readFile(trace, "utf8")).toContain("worktree");

		await dispose();
		await rm(repo.dir, { recursive: true, force: true });
		await rm(trace, { force: true });
	});
});

describe("toolEnvForCheckout changed paths", () => {
	it("includes the old path of a renamed file so it can be passed as a path filter", () => {
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[
				{ filename: "new.ts", status: "renamed", previous_filename: "old.ts" },
				{ filename: "kept.ts", status: "modified" },
			],
			undefined,
		);
		expect([...(env.changedPaths ?? [])].sort()).toEqual([
			"kept.ts",
			"new.ts",
			"old.ts",
		]);
	});
});
