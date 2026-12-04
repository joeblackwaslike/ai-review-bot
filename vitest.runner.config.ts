import { defineConfig } from "vitest/config";
import { VERIFY_TIMEOUT_MS } from "./docker/runner/verify/timeouts.js";

export default defineConfig({
	test: {
		environment: "node",
		include: ["docker/**/*.verify.test.ts"],
		pool: "forks",
		fileParallelism: false,
		testTimeout: VERIFY_TIMEOUT_MS,
	},
});
