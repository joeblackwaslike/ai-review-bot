import { generateText, Output, stepCountIs, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { describe, expect, it } from "vitest";
import { z } from "zod";

const usage = {
	inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const toolCall = (id: string, toolName: string, input: object) => ({
	type: "tool-call" as const,
	toolCallId: id,
	toolName,
	input: JSON.stringify(input),
});

const tools = {
	read_file: tool({
		description: "Read a file",
		inputSchema: z.object({ path: z.string() }),
		execute: async ({ path }) => `contents of ${path}`,
	}),
	find_references: tool({
		description: "Find references",
		inputSchema: z.object({ symbol: z.string() }),
		execute: async ({ symbol }) => [`${symbol} used in a.ts:3`],
	}),
};

const Finding = z.object({ summary: z.string() });

function scriptedModel(finalText: string) {
	const steps = [
		{
			content: [toolCall("1", "read_file", { path: "a.ts" })],
			finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
			usage,
			warnings: [],
		},
		{
			content: [toolCall("2", "find_references", { symbol: "foo" })],
			finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
			usage,
			warnings: [],
		},
		{
			content: [{ type: "text" as const, text: finalText }],
			finishReason: { unified: "stop" as const, raw: "end_turn" },
			usage,
			warnings: [],
		},
	];
	let i = 0;
	const calls: { toolNames: string[] }[] = [];
	const model = new MockLanguageModelV3({
		doGenerate: async (options) => {
			calls.push({
				toolNames: (options.tools ?? []).map((t) => t.name),
			});
			return steps[Math.min(i++, steps.length - 1)] as never;
		},
	});
	return { model, calls };
}

describe("S1 offline: generateText with tools and structured output", () => {
	it("runs two tool steps then returns a parsed object", async () => {
		const { model } = scriptedModel('{"summary":"ok"}');
		const result = await generateText({
			model,
			tools,
			output: Output.object({ schema: Finding }),
			stopWhen: stepCountIs(5),
			prompt: "review",
		});
		expect(result.steps).toHaveLength(3);
		expect(result.output).toEqual({ summary: "ok" });
	});

	it("prepareStep with activeTools [] on the last step hides tools from the model", async () => {
		const { model, calls } = scriptedModel('{"summary":"ok"}');
		await generateText({
			model,
			tools,
			output: Output.object({ schema: Finding }),
			stopWhen: stepCountIs(3),
			prepareStep: ({ stepNumber }) =>
				stepNumber === 2 ? { activeTools: [] } : undefined,
			prompt: "review",
		});
		expect(calls[0]?.toolNames.sort()).toEqual([
			"find_references",
			"read_file",
		]);
		expect(calls[2]?.toolNames).toEqual([]);
	});

	it("resolves at the step cap and throws only when output is read", async () => {
		const { model } = scriptedModel('{"summary":"ok"}');
		const result = await generateText({
			model,
			tools,
			output: Output.object({ schema: Finding }),
			stopWhen: stepCountIs(2),
			prompt: "review",
		});
		expect(result.steps).toHaveLength(2);
		expect(() => result.output).toThrow(/No output generated/);
	});
});
