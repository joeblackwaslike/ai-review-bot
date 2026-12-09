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
import { GitError } from "../materialize/git.js";
import { lookupPrice } from "../pricing.js";
import type { AgentStageContext, AgentStageResult } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";
import { main } from "./main.js";
import { PLACEHOLDER_KEY } from "./placeholder-keys.js";
import { FindingsFileSchema, JobStatusSchema } from "./protocol.js";
import { stagePricing, stageSource } from "./stage-fixture.js";
import { toAgentStageInput } from "./stage-input.js";

const writes = vi.hoisted(() => ({
	order: [] as string[],
	findingsAtDone: false,
	failDone: false,
	failWrite: false,
	uuid: undefined as string | undefined,
}));

vi.mock("node:crypto", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:crypto")>();
	return {
		...real,
		randomUUID: () => writes.uuid ?? real.randomUUID(),
	};
});

vi.mock("node:fs/promises", async (importOriginal) => {
	const real = await importOriginal<typeof import("node:fs/promises")>();
	const { existsSync: exists, readFileSync: read } = await import("node:fs");
	const {
		basename: base,
		dirname: dir,
		join: joined,
	} = await import("node:path");
	const join_status = (jobDir: string): string => {
		try {
			return (
				JSON.parse(read(joined(jobDir, "status.json"), "utf8")) as {
					state: string;
				}
			).state;
		} catch {
			return "none";
		}
	};
	return {
		...real,
		writeFile: async (
			path: string,
			data: string,
			options: Parameters<typeof real.writeFile>[2],
		) => {
			if (writes.failWrite && String(path).includes(".status.json.")) {
				await real.writeFile(path, "partial", options);
				throw new Error("disk full");
			}
			return real.writeFile(path, data, options);
		},
		rm: async (path: string, options: Parameters<typeof real.rm>[1]) => {
			if (base(String(path)) === "findings.json") {
				const status = join_status(dir(String(path)));
				writes.order.push(`rm:findings.json(status ${status})`);
			}
			return real.rm(path, options);
		},
		rename: async (from: string, to: string) => {
			const name = base(to);
			const state =
				name === "status.json"
					? `:${(JSON.parse(read(from, "utf8")) as { state: string }).state}`
					: "";
			writes.order.push(`${name}${state}`);
			if (state === ":done" && writes.failDone) throw new Error("disk full");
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
	pr: {
		number: 7,
		headSha: "a".repeat(40),
		baseSha: "b".repeat(40),
		trusted: true,
	},
	repo: {
		id: 1,
		url: "https://github.com/o/r.git",
		defaultBranch: "main",
	},
	toolEnv: { home: join(root, "home"), root, path: "/usr/bin:/bin" },
	budgets: { jobMs: 1000 },
	stage: JSON.parse(
		JSON.stringify(toAgentStageInput(stageSource, stagePricing)),
	) as unknown,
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
	writes.failDone = false;
	writes.failWrite = false;
	writes.uuid = undefined;
	jobDir = join(root, "jobs", "run1");
	await mkdir(jobDir, { recursive: true });
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

describe("main", () => {
	it("writes findings.json and status.json into the job dir", async () => {
		await writeInput(input());

		await main(jobDir, root, { runStage: async () => reviewed });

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

	it("seeds placeholder provider keys before the agent stage runs", async () => {
		await writeInput(input());
		const before = process.env.ANTHROPIC_API_KEY;
		delete process.env.ANTHROPIC_API_KEY;
		let seen: string | undefined;

		try {
			await main(jobDir, root, {
				runStage: async () => {
					seen = process.env.ANTHROPIC_API_KEY;
					return reviewed;
				},
			});
		} finally {
			if (before === undefined) delete process.env.ANTHROPIC_API_KEY;
			else process.env.ANTHROPIC_API_KEY = before;
		}

		expect(seen).toBe(PLACEHOLDER_KEY);
	});

	it("publishes findings.json before status.json reports done", async () => {
		await writeInput(input());

		await main(jobDir, root, { runStage: async () => reviewed });

		expect(writes.order).toEqual([
			"status.json:running",
			"rm:findings.json(status running)",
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

		await expect(main(inside, root, { runStage })).rejects.toThrow(/checkout/);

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
			main(link, root, { runStage: async () => reviewed }),
		).rejects.toThrow(/checkout/);

		expect(await readdir(target)).toEqual(["input.json"]);
	});

	it("reports running while the stage works", async () => {
		await writeInput(input());
		let during: unknown;

		await main(jobDir, root, {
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

		await main(jobDir, root, {
			runStage: async (context) => {
				seen.push(context);
				return reviewed;
			},
		});

		expect(seen[0]?.owner).toBe("o");
		expect(seen[0]?.resolvedKeys).toEqual(new Set(["k1"]));
		expect(typeof seen[0]?.openTools).toBe("function");
		expect(lookupPrice("anthropic/m", 1)?.output).toBe(15);
	});

	it("records a failed status and rethrows when the stage throws", async () => {
		await writeInput(input());

		await expect(
			main(jobDir, root, {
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
			main(jobDir, root, {
				runStage: async () => ({
					kind: "skip",
					verdict: null,
					discards: [],
					usageByModel: {},
				}),
			}),
		).rejects.toThrow(/skip/);

		expect(await readJson("status.json")).toMatchObject({ state: "failed" });
	});

	it("fails the job on an input that does not match the protocol", async () => {
		await writeInput({ version: 2 });

		await expect(
			main(jobDir, root, { runStage: async () => reviewed }),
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
			main(jobDir, root, {
				runStage: async (context) => {
					context.toolSessions.push(session);
					throw new Error("boom");
				},
			}),
		).rejects.toThrow("boom");

		expect(dispose).toHaveBeenCalledOnce();
	});

	it.each([
		["wt", "..x"],
		["git", "..foo"],
	])("refuses a job dir named like a parent under %s/", async (area, name) => {
		const inside = join(root, area, name);
		await mkdir(inside, { recursive: true });
		await writeFile(join(inside, "input.json"), JSON.stringify(input()));

		await expect(
			main(inside, root, { runStage: async () => reviewed }),
		).rejects.toThrow(/checkout/);

		expect(await readdir(inside)).toEqual(["input.json"]);
	});

	it("removes a findings.json left by an earlier attempt before running", async () => {
		await writeInput(input());
		await writeFile(join(jobDir, "findings.json"), '{"stale":true}');
		let during: string[] = [];

		await main(jobDir, root, {
			runStage: async () => {
				during = await readdir(jobDir);
				return reviewed;
			},
		});

		expect(during).not.toContain("findings.json");
	});

	it("leaves no findings.json beside a failed status when the done write fails", async () => {
		await writeInput(input());
		writes.failDone = true;

		await expect(
			main(jobDir, root, { runStage: async () => reviewed }),
		).rejects.toThrow("disk full");

		const names = await readdir(jobDir);
		expect(names).not.toContain("findings.json");
		expect(names.filter((n) => n.endsWith(".tmp"))).toEqual([]);
		expect(await readJson("status.json")).toMatchObject({ state: "failed" });
	});

	it("never writes through a link planted at the temp path", async () => {
		await writeInput(input());
		const victim = join(root, "victim");
		await writeFile(victim, "keep");
		writes.uuid = "planted";
		await symlink(victim, join(jobDir, ".status.json.planted.tmp"));

		await expect(
			main(jobDir, root, { runStage: async () => reviewed }),
		).rejects.toThrow();

		expect(await readFile(victim, "utf8")).toBe("keep");
	});

	it("writes status through a temp file and a rename, never in place", async () => {
		await writeInput(input());

		await main(jobDir, root, { runStage: async () => reviewed });

		expect(writes.order.filter((n) => n.startsWith("status.json"))).toEqual([
			"status.json:running",
			"status.json:done",
		]);
	});

	it("refuses a job dir reached through a symlinked checkout directory", async () => {
		const store = join(root, "store", "checkouts", "job");
		await mkdir(store, { recursive: true });
		await symlink(join(root, "store", "checkouts"), join(root, "wt"));
		await writeFile(join(store, "input.json"), JSON.stringify(input()));

		await expect(
			main(store, root, { runStage: async () => reviewed }),
		).rejects.toThrow(/checkout/);

		expect(await readdir(store)).toEqual(["input.json"]);
	});

	it("passes the advisory flag of general findings through", async () => {
		await writeInput(input());
		const withAdvisory = {
			...(reviewed as unknown as Record<string, unknown>),
			generalFindings: [
				{ title: "g", body: "b", severity: "P2", advisory: true },
			],
			inlineFindings: [],
		} as unknown as AgentStageResult;

		await main(jobDir, root, { runStage: async () => withAdvisory });

		const parsed = FindingsFileSchema.parse(await readJson("findings.json"));
		expect(parsed.findings[0]?.advisory).toBe(true);
	});

	it("drops only the findings that do not fit the protocol and counts them", async () => {
		await writeInput(input());
		const messy = {
			...(reviewed as unknown as Record<string, unknown>),
			inlineFindings: [
				{
					path: "p".repeat(5000),
					line: 1,
					severity: "P2",
					title: "t",
					body: "b",
					skills: ["a.md"],
				},
				{
					path: "src/a.ts",
					line: 3,
					severity: "P2",
					title: "t",
					body: "b",
					skills: ["evil:label/x"],
				},
				{
					path: "src/a.ts",
					line: 4,
					severity: "P2",
					title: "t",
					body: "b",
					skills: ["ok.md"],
				},
			],
		} as unknown as AgentStageResult;

		await main(jobDir, root, { runStage: async () => messy });

		const parsed = FindingsFileSchema.parse(await readJson("findings.json"));
		expect(parsed.findings.map((f) => [f.line, f.agent])).toEqual([
			[null, "reviewer"],
			[3, "reviewer"],
			[4, "ok.md"],
		]);
		expect(parsed.run.droppedFindings).toBe(1);
		expect(await readJson("status.json")).toMatchObject({ state: "done" });
	});

	it("keeps secrets out of the failed status and the console", async () => {
		await writeInput(input());
		const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		await expect(
			main(jobDir, root, {
				runStage: async () => {
					throw new Error(
						`clone https://x-access-token:${secret}@github.com/o/r failed; Authorization: Bearer ${secret}`,
					);
				},
			}),
		).rejects.toThrow();
		const output = JSON.stringify(logged.mock.calls);
		logged.mockRestore();

		const status = JSON.stringify(await readJson("status.json"));
		expect(status).not.toContain(secret);
		expect(status).not.toContain("x-access-token");
		expect(status).toContain("failed");
		expect(output).not.toContain(secret);
	});

	it("reports a fixed message for a protocol mismatch and a git failure", async () => {
		await writeInput({
			version: 2,
			secret: "ghp_abcdefghijklmnopqrstuvwxyz0123456789",
		});
		await expect(
			main(jobDir, root, { runStage: async () => reviewed }),
		).rejects.toThrow();
		const mismatch = (await readJson("status.json")) as { error: string };
		expect(mismatch.error).toBe(
			"job input or output did not match the protocol",
		);

		await writeInput(input());
		await expect(
			main(jobDir, root, {
				runStage: async () => {
					throw new GitError(
						["clone", "https://u:pw@github.com/o/r"],
						128,
						"fatal: u:pw@github.com denied",
					);
				},
			}),
		).rejects.toThrow();
		const git = (await readJson("status.json")) as { error: string };
		expect(git.error).toBe("git operation failed");
	});

	it("removes the temp file when writing it fails", async () => {
		await writeInput(input());
		writes.failWrite = true;

		await expect(
			main(jobDir, root, { runStage: async () => reviewed }),
		).rejects.toThrow("disk full");

		expect((await readdir(jobDir)).filter((n) => n.endsWith(".tmp"))).toEqual(
			[],
		);
	});

	it("takes the checkout root from the caller, not from input.json", async () => {
		const planted = join(root, "planted-root");
		await mkdir(join(planted, "wt"), { recursive: true });
		await writeInput(
			input({
				toolEnv: { home: join(root, "home"), root: planted, path: "/usr/bin" },
			}),
		);
		const runStage = vi.fn(async () => reviewed);

		await expect(main(jobDir, root, { runStage })).rejects.toThrow(/root/);

		expect(runStage).not.toHaveBeenCalled();
		expect(await readdir(jobDir)).toEqual(["input.json"]);
	});

	it("redacts the error it logs when tool cleanup fails", async () => {
		await writeInput(input());
		const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});

		await main(jobDir, root, {
			runStage: async (context) => {
				context.toolSessions.push({
					env: {} as ToolSession["env"],
					dispose: async () => {
						throw new Error(`cleanup https://u:${secret}@github.com/o/r`);
					},
				});
				return reviewed;
			},
		});
		const output = JSON.stringify(logged.mock.calls);
		logged.mockRestore();

		expect(output).toContain("cleanup");
		expect(output).not.toContain(secret);
	});

	it.each([
		[
			"a trusted root that does not exist",
			() => join(root, "no-such-root"),
			/ENOENT/,
		],
		[
			"a trusted root that is a file",
			() => join(jobDir, "input.json"),
			/ENOTDIR/,
		],
	])("writes and removes nothing when %s", async (_name, trustedRoot, failure) => {
		await writeInput(input());
		await writeFile(join(jobDir, "findings.json"), '{"prior":true}');
		const runStage = vi.fn(async () => reviewed);

		await expect(main(jobDir, trustedRoot(), { runStage })).rejects.toThrow(
			failure,
		);

		expect(runStage).not.toHaveBeenCalled();
		expect((await readdir(jobDir)).sort()).toEqual([
			"findings.json",
			"input.json",
		]);
		expect(await readFile(join(jobDir, "findings.json"), "utf8")).toBe(
			'{"prior":true}',
		);
	});

	it("fails closed when the checkout directory cannot be resolved", async () => {
		await writeInput(input());
		await symlink("wt", join(root, "wt"));
		const runStage = vi.fn(async () => reviewed);

		await expect(main(jobDir, root, { runStage })).rejects.toThrow(/ELOOP/);

		expect(runStage).not.toHaveBeenCalled();
		expect(await readdir(jobDir)).toEqual(["input.json"]);
	});
});
