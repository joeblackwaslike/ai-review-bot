import { readFileSync } from "node:fs";
import { generateText, Output, stepCountIs, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveSubscriptionAuth } from "./auth.js";
import { createAIModel } from "./models.js";

const diffPath = process.env.S4_DIFF;
const agents = Number(process.env.S4_AGENTS ?? 9);
const stepCap = Number(process.env.S4_STEPS ?? 6);
const concurrency = 4;
const DIFF_BUDGET_CHARS = 200_000;

const FOCUS = [
	"correctness bugs",
	"security",
	"error handling",
	"tests",
	"performance",
	"API design",
	"concurrency",
	"docs accuracy",
	"dependencies",
];

async function pool<T>(items: T[], n: number, fn: (item: T) => Promise<void>) {
	const queue = [...items];
	await Promise.all(
		Array.from({ length: n }, async () => {
			for (let item = queue.shift(); item; item = queue.shift()) await fn(item);
		}),
	);
}

describe.skipIf(!diffPath)("S4: tool-loop latency on a large diff", () => {
	it("measures wall clock for N agents at concurrency 4", async () => {
		const diff = readFileSync(diffPath as string, "utf8").slice(
			0,
			DIFF_BUDGET_CHARS,
		);
		const files = [...diff.matchAll(/^diff --git a\/(\S+)/gm)].map((m) => m[1]);
		const auth = await resolveSubscriptionAuth("anthropic");
		const model = createAIModel(
			{ provider: "anthropic", model: "claude-sonnet-5-5" },
			auth,
		);
		const rows: {
			focus: string;
			ms: number;
			steps: number;
			stepMs: number[];
		}[] = [];
		const started = Date.now();

		await pool(FOCUS.slice(0, agents), concurrency, async (focus) => {
			const t0 = Date.now();
			const stepMs: number[] = [];
			let last = t0;
			const result = await generateText({
				model,
				tools: {
					read_file: tool({
						description: "Read a file from the PR head by path",
						inputSchema: z.object({ path: z.string() }),
						execute: async ({ path }) =>
							files.includes(path)
								? `(first 2000 chars) ${diff.slice(diff.indexOf(`a/${path}`), diff.indexOf(`a/${path}`) + 2000)}`
								: "file not found",
					}),
					find_references: tool({
						description: "Find lines in the repo that reference a symbol",
						inputSchema: z.object({ symbol: z.string() }),
						execute: async ({ symbol }) =>
							diff
								.split("\n")
								.filter((l) => l.includes(symbol))
								.slice(0, 20)
								.join("\n") || "no references",
					}),
				},
				output: Output.object({
					schema: z.object({
						findings: z.array(z.object({ summary: z.string() })).max(5),
					}),
				}),
				stopWhen: stepCountIs(stepCap),
				prepareStep: ({ stepNumber }) =>
					stepNumber === stepCap - 1 ? { activeTools: [] } : undefined,
				onStepFinish: () => {
					const now = Date.now();
					stepMs.push(now - last);
					last = now;
				},
				messages: [
					{
						role: "user",
						content: [
							{
								type: "text",
								text: `PR diff:\n${diff}`,
								providerOptions: {
									anthropic: { cacheControl: { type: "ephemeral" } },
								},
							},
							{
								type: "text",
								text: `You review only for ${focus}. Use read_file and find_references to verify cross-file claims before reporting, then return up to 5 findings.`,
							},
						],
					},
				],
			});
			rows.push({
				focus,
				ms: Date.now() - t0,
				steps: result.steps.length,
				stepMs,
			});
		});

		console.log(
			JSON.stringify({
				agents,
				stepCap,
				concurrency,
				diffChars: diff.length,
				wallMs: Date.now() - started,
				rows,
			}),
		);
		expect(rows).toHaveLength(Math.min(agents, FOCUS.length));
	}, 780_000);
});
