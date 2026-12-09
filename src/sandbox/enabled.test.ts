import { afterEach, describe, expect, it } from "vitest";
import { REVIEWER_TUNING } from "../reviewer-tuning.js";
import { sandboxEnabled } from "./enabled.js";

const toolLoop = REVIEWER_TUNING.toolLoop;
afterEach(() => {
	REVIEWER_TUNING.toolLoop = toolLoop;
});

describe("sandboxEnabled", () => {
	it("needs tools on and a runner image", () => {
		REVIEWER_TUNING.toolLoop = true;
		expect(sandboxEnabled({ RUNNER_IMAGE: "img" })).toBe(true);
		expect(sandboxEnabled({})).toBe(false);
		expect(sandboxEnabled({ RUNNER_IMAGE: "  " })).toBe(false);
		REVIEWER_TUNING.toolLoop = false;
		expect(sandboxEnabled({ RUNNER_IMAGE: "img" })).toBe(false);
	});
});

describe("module graph", () => {
	it("does not load the sandbox SDK when the flag module loads", async () => {
		const { readFile } = await import("node:fs/promises");
		const source = await readFile(
			new URL("../github-app.ts", import.meta.url),
			"utf8",
		);

		expect(source).not.toMatch(
			/^import (?!type)[^;]*from "\.\/sandbox\/(wiring|run-sandbox-review)\.js"/m,
		);
	});
});
