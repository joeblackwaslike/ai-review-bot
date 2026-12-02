import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["docker/**/*.verify.test.ts"],
		pool: "forks",
		testTimeout: 120_000,
	},
});
