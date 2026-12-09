import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkE2eEnv, parseTarget } from "./e2e-guard.js";

const ready = {
	SANDBOX_E2E: "1",
	SANDBOX_E2E_PR: "o/r#12",
	SANDBOX_E2E_SENDER: "alice",
	VERCEL_OIDC_TOKEN: "t",
	RUNNER_IMAGE: "img",
	JOB_BUNDLE_PATH: "/d/job-abc.mjs",
	KV_REST_API_URL: "u",
	KV_REST_API_TOKEN: "k",
	ANTHROPIC_API_KEY: "sk",
};

describe("checkE2eEnv", () => {
	it("passes when opted in with Vercel auth and every input", () => {
		expect(checkE2eEnv(ready)).toEqual({ ok: true });
	});

	it("accepts a Vercel access token with team and project in place of OIDC", () => {
		const { VERCEL_OIDC_TOKEN: _drop, ...rest } = ready;
		expect(
			checkE2eEnv({
				...rest,
				VERCEL_TOKEN: "t",
				VERCEL_TEAM_ID: "team",
				VERCEL_PROJECT_ID: "prj",
			}),
		).toEqual({ ok: true });
	});

	it("refuses without the explicit opt-in, even with everything else set", () => {
		const { SANDBOX_E2E: _drop, ...rest } = ready;
		const result = checkE2eEnv(rest);
		expect(result.ok).toBe(false);
		expect(result.ok === false && result.problems.join(" ")).toMatch(
			/SANDBOX_E2E=1/,
		);
	});

	it("refuses without Vercel auth", () => {
		const { VERCEL_OIDC_TOKEN: _drop, ...rest } = ready;
		const result = checkE2eEnv(rest);
		expect(result.ok === false && result.problems.join(" ")).toMatch(/Vercel/);
	});

	it("names every missing input", () => {
		const problems = problemsOf({ SANDBOX_E2E: "1" });
		expect(problems).toEqual(
			expect.arrayContaining([
				expect.stringContaining("Vercel auth is missing"),
				expect.stringContaining("ANTHROPIC_API_KEY"),
				expect.stringContaining("SANDBOX_E2E_PR=owner/repo#number"),
				"set SANDBOX_E2E_SENDER",
				"set RUNNER_IMAGE",
				"set JOB_BUNDLE_PATH",
				"set KV_REST_API_URL",
				"set KV_REST_API_TOKEN",
			]),
		);
		expect(problems).toHaveLength(8);
	});
});

describe("parseTarget", () => {
	it("reads owner, repo and PR number", () => {
		expect(parseTarget("o/r#12")).toEqual({
			owner: "o",
			repo: "r",
			pullNumber: 12,
		});
	});

	it("rejects dot segments in either part", () => {
		expect(parseTarget("o/..#1")).toBeNull();
		expect(parseTarget("./r#1")).toBeNull();
	});

	it("rejects anything else", () => {
		expect(parseTarget("o/r")).toBeNull();
		expect(parseTarget("o/r#0")).toBeNull();
		expect(parseTarget("../x#1")).toBeNull();
	});
});

const problemsOf = (env: Record<string, string | undefined>) => {
	const result = checkE2eEnv(env);
	return result.ok ? [] : result.problems;
};

describe("checkE2eEnv refusals", () => {
	it.each([
		[
			"a token without a team",
			{
				VERCEL_OIDC_TOKEN: undefined,
				VERCEL_TOKEN: "t",
				VERCEL_PROJECT_ID: "p",
			},
		],
		[
			"a token without a project",
			{ VERCEL_OIDC_TOKEN: undefined, VERCEL_TOKEN: "t", VERCEL_TEAM_ID: "x" },
		],
		["a whitespace OIDC token", { VERCEL_OIDC_TOKEN: "   " }],
	])("refuses %s", (_n, patch) => {
		expect(problemsOf({ ...ready, ...patch }).join(" ")).toMatch(/Vercel/);
	});

	it.each(["true", "yes", "0", "", " 1"])("refuses SANDBOX_E2E=%j", (value) => {
		expect(problemsOf({ ...ready, SANDBOX_E2E: value }).join(" ")).toMatch(
			/SANDBOX_E2E=1/,
		);
	});

	it.each([
		"SANDBOX_E2E_SENDER",
		"RUNNER_IMAGE",
		"JOB_BUNDLE_PATH",
		"KV_REST_API_URL",
		"KV_REST_API_TOKEN",
	])("names %s when it is missing or blank", (name) => {
		expect(problemsOf({ ...ready, [name]: undefined })).toContain(
			`set ${name}`,
		);
		expect(problemsOf({ ...ready, [name]: "  " })).toContain(`set ${name}`);
	});

	it("needs the provider key of the selected reviewer and names it", () => {
		const { ANTHROPIC_API_KEY: _drop, ...rest } = ready;
		expect(problemsOf(rest)).toEqual([
			expect.stringContaining("ANTHROPIC_API_KEY"),
		]);
		expect(problemsOf({ ...rest, OPENAI_API_KEY: "k" })).toEqual([
			expect.stringContaining("ANTHROPIC_API_KEY"),
		]);
		expect(
			problemsOf({
				...rest,
				SANDBOX_E2E_REVIEWER: "codex",
				OPENAI_API_KEY: "k",
			}),
		).toEqual([]);
		expect(problemsOf({ ...ready, SANDBOX_E2E_REVIEWER: "openai" })).toEqual([
			expect.stringContaining("OPENAI_API_KEY"),
		]);
	});

	it("accepts the derived provider key name", () => {
		const { ANTHROPIC_API_KEY: _drop, ...rest } = ready;
		expect(
			problemsOf({ ...rest, AI_REVIEW_PROVIDERS__ANTHROPIC__API_KEY: "k" }),
		).toEqual([]);
	});

	it("refuses under CI unless explicitly allowed", () => {
		expect(problemsOf({ ...ready, CI: "true" }).join(" ")).toMatch(/CI/);
		expect(
			problemsOf({ ...ready, CI: "true", SANDBOX_E2E_ALLOW_CI: "1" }),
		).toEqual([]);
	});
});

describe("the e2e script", () => {
	const script = join(import.meta.dirname, "../../scripts/sandbox-e2e.ts");
	const hasBun = spawnSync("bun", ["--version"]).status === 0;

	it.skipIf(!hasBun)(
		"exits 2 before touching GitHub or Vercel when the environment is empty",
		() => {
			const run = spawnSync("bun", [script], {
				env: { PATH: process.env.PATH ?? "" },
				encoding: "utf8",
			});

			expect(run.status).toBe(2);
			expect(run.stderr).toContain("did not run");
			expect(run.stdout).not.toContain("starting");
		},
	);

	it.skipIf(!hasBun)(
		"exits non-zero on a missing job bundle before any review is posted",
		() => {
			const run = spawnSync("bun", [script], {
				env: {
					PATH: process.env.PATH ?? "",
					...ready,
					JOB_BUNDLE_PATH: "/nonexistent/job-abc123abc123.mjs",
				},
				encoding: "utf8",
			});

			expect(run.status).toBe(2);
			expect(run.stderr).toContain("job-abc123abc123.mjs");
			expect(run.stdout).not.toContain("starting");
		},
	);
});
