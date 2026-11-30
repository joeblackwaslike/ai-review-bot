import { afterEach, describe, expect, it, vi } from "vitest";
import { isolatedEnv } from "./git-env.js";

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

	it("points global config at /dev/null and keeps unrelated variables", () => {
		vi.stubEnv("KEEP_ME", "1");
		const env = isolatedEnv();
		expect(env.GIT_CONFIG_GLOBAL).toBe("/dev/null");
		expect(env.GIT_CONFIG_NOSYSTEM).toBe("1");
		expect(env.KEEP_ME).toBe("1");
	});
});
