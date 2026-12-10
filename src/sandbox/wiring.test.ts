import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppConfig } from "../config.js";
import { createFakeKv } from "../feedback/kv.fake.js";
import { REVIEWER_TUNING } from "../reviewer-tuning.js";
import type { ReviewRunMessage } from "../scheduler.js";
import { sandboxEnabled } from "./enabled.js";
import { createFakeSandboxClient } from "./fake-client.js";
import { buildSandboxReviewDeps, jobBundle, providerKeys } from "./wiring.js";

const toolLoop = REVIEWER_TUNING.toolLoop;
afterEach(() => {
	REVIEWER_TUNING.toolLoop = toolLoop;
});

const message: ReviewRunMessage = {
	reviewer: "claude",
	owner: "o",
	repo: "r",
	pullNumber: 4,
	headSha: "a".repeat(40),
	action: "opened",
	installationId: 5,
	runId: "run1",
};

const config = {
	reviewer: "claude",
	reviewCommentPrefix: "ai-review",
} as unknown as AppConfig;

function wire(
	env: Record<string, string | undefined>,
	extra: { buildDir?: string } = {},
) {
	const kv = createFakeKv();
	const request = vi.fn(async () => ({ data: {} }));
	const deps = buildSandboxReviewDeps({
		app: { octokit: { request } },
		octokit: {
			request: request as never,
			paginate: async () => [],
		},
		config,
		message,
		kv,
		...extra,
		loadOverrides: async () => ({}),
		diffOnly: async () => "reviewed" as const,
		env,
		client: createFakeSandboxClient(),
		emit: () => undefined,
	});
	return { deps, kv, request };
}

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

const dir = mkdtempSync(join(tmpdir(), "bundle-"));
writeFileSync(join(dir, "job-abc123abc123.mjs"), "export {}");

describe("jobBundle", () => {
	it("returns null and warns once, naming the file, when it does not exist", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		const env = { JOB_BUNDLE_PATH: `${dir}/job-deadbeef.mjs` };

		expect(jobBundle("/root", env)).toBeNull();
		expect(jobBundle("/root", env)).toBeNull();

		expect(warn).toHaveBeenCalledTimes(1);
		expect(String(warn.mock.calls[0]?.[0])).toContain("job-deadbeef.mjs");
		warn.mockRestore();
	});

	it("places a hashed bundle under the sandbox bin dir", () => {
		const found = jobBundle("/root", {
			JOB_BUNDLE_PATH: `${dir}/job-abc123abc123.mjs`,
		});
		expect(found?.entry).toBe("/root/bin/job-abc123abc123.mjs");
	});

	it("finds the single hashed bundle in the build dir when JOB_BUNDLE_PATH is unset", () => {
		expect(jobBundle("/root", {}, dir)?.entry).toBe(
			"/root/bin/job-abc123abc123.mjs",
		);
	});

	it("stays off when the build dir holds two bundles", () => {
		const two = mkdtempSync(join(tmpdir(), "bundle2-"));
		writeFileSync(join(two, "job-aaaaaaaaaaaa.mjs"), "");
		writeFileSync(join(two, "job-bbbbbbbbbbbb.mjs"), "");
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		expect(jobBundle("/root", {}, two)).toBeNull();
		warn.mockRestore();
	});

	it("stays off with a warning when the build dir cannot be read", () => {
		const locked = mkdtempSync(join(tmpdir(), "bundle3-"));
		chmodSync(locked, 0o000);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		try {
			expect(jobBundle("/root", {}, locked)).toBeNull();
			expect(String(warn.mock.calls[0]?.[0])).toContain("cannot read");
		} finally {
			chmodSync(locked, 0o700);
			warn.mockRestore();
		}
	});

	it("refuses anything that is not a hashed job bundle", () => {
		expect(jobBundle("/root", {}, "/nonexistent")).toBeNull();
		expect(jobBundle("/root", { JOB_BUNDLE_PATH: "/x/evil.sh" })).toBeNull();
	});
});

describe("providerKeys", () => {
	it("returns only the providers that have a key", () => {
		expect(
			providerKeys({ ANTHROPIC_API_KEY: "sk-a", OPENAI_API_KEY: "  " }),
		).toEqual({ anthropic: "sk-a" });
	});
});

describe("buildSandboxReviewDeps", () => {
	const on = {
		RUNNER_IMAGE: "img",
		JOB_BUNDLE_PATH: `${dir}/job-abc123abc123.mjs`,
	};

	it("returns null while the flag is off", () => {
		REVIEWER_TUNING.toolLoop = false;
		expect(wire(on).deps).toBeNull();
	});

	it("returns null without a job bundle", () => {
		REVIEWER_TUNING.toolLoop = true;
		expect(
			wire({ RUNNER_IMAGE: "img" }, { buildDir: "/nonexistent" }).deps,
		).toBeNull();
	});

	it("takes the same per-commit claim as the diff-only path", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const { deps, kv } = wire(on);

		await expect(deps?.claim.acquire()).resolves.toBe(true);

		expect(
			await kv.get(`review-claim:anthropic:o/r#4@${"a".repeat(40)}`),
		).toContain("run1");
	});

	it("posts the stored check run payload as given", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const { deps, request } = wire(on);

		await deps?.recordCheckRun({ name: "n" });

		expect(request).toHaveBeenCalledWith(
			"POST /repos/{owner}/{repo}/check-runs",
			{ name: "n" },
		);
	});
});

describe("jobBundle names", () => {
	it("rejects a name the bundle script cannot produce", () => {
		writeFileSync(join(dir, "job-a.mjs"), "export {}");

		expect(
			jobBundle("/root", { JOB_BUNDLE_PATH: `${dir}/job-a.mjs` }),
		).toBeNull();
	});
});
