import { generateText, Output, stepCountIs, tool } from "ai";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { resolveSubscriptionAuth } from "./auth.js";
import { createAIModel } from "./models.js";

const live = process.env.LIVE_SPIKE === "1";

describe.skipIf(!live)("S1 live: Anthropic subscription auth", () => {
	it("runs a 2-tool loop and returns a parsed object", async () => {
		const auth = await resolveSubscriptionAuth("anthropic");
		const model = createAIModel(
			{ provider: "anthropic", model: "claude-haiku-5-5" },
			auth,
		);
		const calls: string[] = [];
		const started = Date.now();
		const result = await generateText({
			model,
			tools: {
				read_file: tool({
					description: "Read a file by path",
					inputSchema: z.object({ path: z.string() }),
					execute: async ({ path }) => {
						calls.push(`read_file:${path}`);
						return "export const answer = 42;";
					},
				}),
				find_references: tool({
					description: "Find references to a symbol",
					inputSchema: z.object({ symbol: z.string() }),
					execute: async ({ symbol }) => {
						calls.push(`find_references:${symbol}`);
						return [`${symbol} used in b.ts:3`];
					},
				}),
			},
			output: Output.object({ schema: z.object({ summary: z.string() }) }),
			stopWhen: stepCountIs(6),
			prompt:
				"Call read_file on a.ts, then find_references for `answer`, then return a one-sentence summary.",
		});
		console.log(
			JSON.stringify({
				ms: Date.now() - started,
				steps: result.steps.length,
				calls,
				output: result.output,
			}),
		);
		expect(calls.length).toBeGreaterThanOrEqual(2);
		expect(result.output.summary.length).toBeGreaterThan(0);
	}, 120_000);

	it("accepts a tool-free final step with activeTools [] after tool results", async () => {
		const auth = await resolveSubscriptionAuth("anthropic");
		const model = createAIModel(
			{ provider: "anthropic", model: "claude-haiku-5-5" },
			auth,
		);
		const calls: string[] = [];
		const stepTools: number[] = [];
		const result = await generateText({
			model,
			tools: {
				read_file: tool({
					description: "Read a file by path",
					inputSchema: z.object({ path: z.string() }),
					execute: async ({ path }) => {
						calls.push(`read_file:${path}`);
						return "export const answer = 42;";
					},
				}),
			},
			output: Output.object({ schema: z.object({ summary: z.string() }) }),
			stopWhen: stepCountIs(2),
			prepareStep: ({ stepNumber }) => {
				stepTools.push(stepNumber);
				return stepNumber === 1 ? { activeTools: [] } : undefined;
			},
			prompt:
				"Call read_file on a.ts, then return a one-sentence summary of it.",
		});
		expect(calls).toEqual(["read_file:a.ts"]);
		expect(result.steps).toHaveLength(2);
		expect(result.output.summary.length).toBeGreaterThan(0);
	}, 120_000);
});
