import {
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lookupPrice } from "../pricing.js";
import type { AgentStageContext, AgentStageResult } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";
import { main } from "./main.js";
import { FindingsFileSchema, JobStatusSchema } from "./protocol.js";

const writes = vi.hoisted(() => ({
	order: [] as string[],
	findingsAtDone: false,
}));

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const { existsSync: exists, readFileSync: read } = await import("node:fs");
	const {
		basename: base,
		dirname: dir,
		join: joined,
	} = await import("node:path");
	return {
		...real,
		rename: async (from: string, to: string) => {
			const name = base(to);
			const state =
				name === "status.json"
					? `:${(JSON.parse(read(from, "utf8")) as { state: string }).state}`
					: "";
			writes.order.push(`${name}${state}`);
			if (state === ":done") {
				writes.findingsAtDone = exists(joined(dir(to), "findings.json"));
			}
			return real.rename(from, to);
		},
	};
});

const reviewed = {
	kind: "reviewed",
	model: "anthropic/m",
	generalFindings: [{ title: "General", body: "body one", severity: "P1" }],
	inlineFindings: [
		{
			path: "src/a.ts",
			line: 3,
			severity: "P2",
			title: "Inline",
			body: "body two",
			skills: ["code-reviewer.md"],
		},
	],
	agentRecords: [
		{ skill: "code-reviewer.md", attempt: 1, status: "ok", durationMs: 5 },
	],
	usageByModel: {
		"anthropic/m": [
			{ promptTokens: 10, cachedPromptTokens: 0, completionTokens: 2 },
		],
	},
	discards: [],
} as unknown as AgentStageResult;

let root: string;
let jobDir: string;

const input = (over: Record<string, unknown> = {}) => ({
	version: 1,
	runId: "run1",
	pr: { number: 7, headSha: "a".repeat(40), baseSha: "b".repeat(40) },
	repo: {
		id: 1,
		url: "https://github.com/o/r.git",
		defaultBranch: "main",
	},
	toolEnv: { home: join(root, "home"), root, path: "/usr/bin:/bin" },
	budgets: { jobMs: 1000 },
	stage: {
		owner: "o",
		repo: "r",
		headSha: "a".repeat(40),
		files: [],
		resolvedKeys: ["k"],
		resolvedNowIds: [],
		pricing: { "anthropic/m": { input: 3, cachedInput: 1, output: 15 } },
	},
	...over,
});

const writeInput = (value: unknown) =>
	writeFile(join(jobDir, "input.json"), JSON.stringify(value));
const readJson = async (name: string) =>
	JSON.parse(await readFile(join(jobDir, name), "utf8")) as unknown;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "job-main-"));
	writes.order.length = 0;
	writes.findingsAtDone = false;
	jobDir = join(root, "jobs", "run1");
	await mkdir(jobDir, { recursive: true });
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("main", () => {
	it("writes findings.json and status.json into the job dir", async () => {
		await writeInput(input());

		await main(jobDir, { runStage: async () => reviewed });

		const findings = FindingsFileSchema.parse(await readJson("findings.json"));
		expect(findings.findings).toEqual([
			expect.objectContaining({ path: null, line: null, severity: "P1" }),
			expect.objectContaining({
				path: "src/a.ts",
				line: 3,
				severity: "P2",
				agent: "code-reviewer.md",
			}),
		]);
		expect(findings.run.model).toBe("anthropic/m");
		const status = JobStatusSchema.parse(await readJson("status.json"));
		expect(status.state).toBe("done");
		expect((await readdir(jobDir)).sort()).toEqual([
			"findings.json",
			"input.json",
			"status.json",
		]);
	});

	it("publishes findings.json before status.json reports done", async () => {
		await writeInput(input());

		await main(jobDir, { runStage: async () => reviewed });

		expect(writes.order).toEqual([
			"status.json:running",
			"findings.json",
			"status.json:done",
		]);
		expect(writes.findingsAtDone).toBe(true);
	});

	it("refuses a job dir inside the checkout root and writes nothing there", async () => {
		const inside = join(root, "wt", "1", "wt-1", "planted");
		await mkdir(inside, { recursive: true });
		await writeFile(join(inside, "input.json"), JSON.stringify(input()));
		const runStage = vi.fn(async () => reviewed);

		await expect(main(inside, { runStage })).rejects.toThrow(/checkout/);

		expect(runStage).not.toHaveBeenCalled();
		expect(await readdir(inside)).toEqual(["input.json"]);
	});

	it("refuses a job dir that reaches the checkout root through a symlink", async () => {
		const target = join(root, "wt", "1", "wt-1");
		await mkdir(target, { recursive: true });
		const link = join(root, "jobs", "link");
		await symlink(target, link);
		await writeFile(join(target, "input.json"), JSON.stringify(input()));

		await expect(
			main(link, { runStage: async () => reviewed }),
		).rejects.toThrow(/checkout/);

		expect(await readdir(target)).toEqual(["input.json"]);
	});

	it("reports running while the stage works", async () => {
		await writeInput(input());
		let during: unknown;

		await main(jobDir, {
			runStage: async () => {
				during = await readJson("status.json");
				return reviewed;
			},
		});

		expect(during).toMatchObject({ state: "running" });
	});

	it("rebuilds the stage context and loads the trusted price snapshot", async () => {
		await writeInput(input());
		const seen: AgentStageContext[] = [];

		await main(jobDir, {
			runStage: async (context) => {
				seen.push(context);
				return reviewed;
			},
		});

		expect(seen[0]?.owner).toBe("o");
		expect(seen[0]?.resolvedKeys).toEqual(new Set(["k"]));
		expect(typeof seen[0]?.openTools).toBe("function");
		expect(lookupPrice("anthropic/m", 1)?.output).toBe(15);
	});

	it("records a failed status and rethrows when the stage throws", async () => {
		await writeInput(input());

		await expect(
			main(jobDir, {
				runStage: async () => {
					throw new Error("boom");
				},
			}),
		).rejects.toThrow("boom");

		expect(await readJson("status.json")).toMatchObject({
			state: "failed",
			error: "boom",
		});
		expect(await readdir(jobDir)).not.toContain("findings.json");
	});

	it("fails the job when the stage does not produce a review", async () => {
		await writeInput(input());

		await expect(
			main(jobDir, {
				runStage: async () => ({ kind: "skip", verdict: null, discards: [] }),
			}),
		).rejects.toThrow(/skip/);

		expect(await readJson("status.json")).toMatchObject({ state: "failed" });
	});

	it("fails the job on an input that does not match the protocol", async () => {
		await writeInput({ version: 2 });

		await expect(
			main(jobDir, { runStage: async () => reviewed }),
		).rejects.toThrow();

		expect(await readJson("status.json")).toMatchObject({ state: "failed" });
	});

	it("disposes tool sessions however the stage ends", async () => {
		await writeInput(input());
		const dispose = vi.fn(async () => {});
		const session: ToolSession = {
			env: {} as ToolSession["env"],
			dispose,
		};

		await expect(
			main(jobDir, {
				runStage: async (context) => {
					context.toolSessions.push(session);
					throw new Error("boom");
				},
			}),
		).rejects.toThrow("boom");

		expect(dispose).toHaveBeenCalledOnce();
	});
});
