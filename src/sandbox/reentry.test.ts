import { describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.js";
import type { ReviewRunMessage } from "../scheduler.js";
import { createReentry } from "./reentry.js";

const config = {} as AppConfig;
const message: ReviewRunMessage = {
	reviewer: "claude",
	owner: "o",
	repo: "r",
	pullNumber: 4,
	headSha: "abc",
	action: "opened",
	installationId: 9,
	runId: "run:1",
};

describe("createReentry", () => {
	it("republishes the same message with a delay and its own dedupe id", async () => {
		const publish = vi.fn().mockResolvedValue({ messageId: "m" });
		const reentry = createReentry(config, message, {
			now: () => 1_000,
			publish,
		});

		await expect(reentry.at(16_500, "lookup")).resolves.toBe(true);

		expect(publish).toHaveBeenCalledWith(config, message, 16, {
			dedupeId: "run-1-lookup-16500",
		});
	});

	it("reports false when QStash refuses the message", async () => {
		const publish = vi.fn().mockResolvedValue(null);
		const reentry = createReentry(config, message, { publish });
		await expect(reentry.at(Date.now() + 5000, "lookup")).resolves.toBe(false);
	});

	it("hands off to diff-only under the fallback dedupe id", async () => {
		const publish = vi.fn().mockResolvedValue({ messageId: "m" });
		const reentry = createReentry(config, message, { publish });

		await expect(reentry.diffOnly()).resolves.toBe(true);

		expect(publish).toHaveBeenCalledWith(
			config,
			{ ...message, mode: "diff-only" },
			0,
			{ dedupeId: "run-1-fallback" },
		);
	});
});
