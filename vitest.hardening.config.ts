import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		include: ["src/**/*.hardening.test.ts"],
		pool: "forks",
	},
});
