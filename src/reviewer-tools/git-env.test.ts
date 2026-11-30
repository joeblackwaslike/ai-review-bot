import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";
import { gitShowReader } from "./git-show-reader.js";

afterEach(() => vi.unstubAllEnvs());

describe("isolatedEnv", () => {
	it.each([
		"GIT_DIR",
		"GIT_INDEX_FILE",
		"GIT_WORK_TREE",
		"GIT_CONFIG_PARAMETERS",
		"GIT_CONFIG_COUNT",
		"GIT_COMMON_DIR",
		"GIT_OBJECT_DIRECTORY",
		"GIT_ALTERNATE_OBJECT_DIRECTORIES",
	])("drops %s before it reaches the child", (name) => {
		vi.stubEnv(name, "/elsewhere");
		expect(isolatedEnv()[name]).toBeUndefined();
	});

	it("points global config at /dev/null and disables prompts, replace refs and LFS smudging", () => {
		const env = isolatedEnv();
		expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
		expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(env.GIT_NO_REPLACE_OBJECTS).toBe("1");
		expect(env.GIT_TERMINAL_PROMPT).toBe("0");
		expect(env.GIT_LFS_SKIP_SMUDGE).toBe("1");
		expect(env.LC_ALL).toBe("C");
	});

	it("does not pass LANG, since LC_ALL=C overrides it", () => {
		vi.stubEnv("LANG", "de_DE.UTF-8");
		expect(isolatedEnv().LANG).toBeUndefined();
	});

	it("keeps PATH from the parent", () => {
		expect(isolatedEnv().PATH).toBe(process.env.PATH);
	});

	it.each([
		"ANTHROPIC_API_KEY",
		"OPENAI_API_KEY",
		"SECRET_X",
	])("does not pass %s to the child", (name) => {
		vi.stubEnv(name, "s3cret");
		expect(isolatedEnv()[name]).toBeUndefined();
	});

	it("is enough for the fixture repo and the blob reader to work", async () => {
		vi.stubEnv("ANTHROPIC_API_KEY", "s3cret");
		const repo = await makeFixtureRepo({ "a.txt": "hi\n" });
		try {
			const result = await gitShowReader(repo.dir, repo).read("head", "a.txt");
			expect(result).toMatchObject({ kind: "text", text: "hi\n" });
		} finally {
			await rm(repo.dir, { recursive: true, force: true });
		}
	});
});
