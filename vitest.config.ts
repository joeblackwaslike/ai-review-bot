import { defineConfig } from "vitest/config";

export default defineConfig({
	test: {
		environment: "node",
		setupFiles: ["src/test-setup.ts"],
		include: ["src/**/*.test.ts", "api/**/*.test.ts"],
		exclude: [
			"**/node_modules/**",
			"docker/**",
			"**/*.hardening.test.ts",
			"src/replay/seeds/**/base/**",
			"src/replay/seeds/**/head/**",
		],
	},
});
