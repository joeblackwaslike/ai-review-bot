import { rm } from "node:fs/promises";
import { APICallError } from "@ai-sdk/provider";
import { MockLanguageModelV3 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageFromError } from "../agent-failure.js";
import { ModelReviewSchema, runAgent } from "../review.js";
import { REVIEWER_TUNING } from "../reviewer-tuning.js";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";
import {
	FINAL_RESERVE_MS,
	MAX_STEPS,
	runToolAgent,
	sleepMs,
	type ToolAgentArgs,
} from "./loop.js";
import { createReviewerTools, type ToolEnv } from "./tool-set.js";
import type { SymbolBackend, Workspace } from "./types.js";

const modelRef = vi.hoisted(() => ({ current: undefined as unknown }));
vi.mock("../models.js", async (importOriginal) => ({
	...(await importOriginal<typeof import("../models.js")>()),
	createAIModel: () => modelRef.current,
}));

const usage = {
	inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
	outputTokens: { total: 5, text: 5, reasoning: 0 },
};

const finding = (evidence: string) => ({
	title: "t",
	body: "b",
	severity: "P2",
	category: "bug",
	confidence: 0.8,
	evidence,
	suppressible: false,
	relation: null,
});

const finalText = (...evidence: string[]) =>
	JSON.stringify({
		event: "COMMENT",
		general_findings: evidence.map(finding),
		inline_comments: [],
	});

const toolStep = (...calls: Array<[string, object]>) => ({
	content: calls.map(([toolName, input], i) => ({
		type: "tool-call" as const,
		toolCallId: `call-${toolName}-${i}-${Math.random()}`,
		toolName,
		input: JSON.stringify(input),
	})),
	finishReason: { unified: "tool-calls" as const, raw: "tool_use" },
	usage,
	warnings: [],
});

const answerStep = (text: string) => ({
	content: [{ type: "text" as const, text }],
	finishReason: { unified: "stop" as const, raw: "end_turn" },
	usage,
	warnings: [],
});

const dirs: string[] = [];
afterEach(async () => {
	vi.useRealTimers();
	REVIEWER_TUNING.toolLoop = false;
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

const backend: SymbolBackend = {
	available: () => "ready",
	symbols: async () => [],
	find: async () => [],
	references: async () => [],
};

async function toolEnv(
	over: Partial<Omit<ToolEnv, "git" | "changedPaths">> = {},
): Promise<ToolEnv> {
	const repo = await makeFixtureRepo({ "a.ts": "one\ntwo\nthree\n" });
	dirs.push(repo.dir);
	const ws: Workspace = {
		headRoot: repo.dir,
		baseRoot: async () => repo.dir,
		renamedFrom: () => undefined,
		excluded: () => false,
		skippedPaths: [],
		trusted: true,
	};
	return {
		blobs: gitShowReader(repo.dir, repo),
		ws,
		symbols: backend,
		...over,
	};
}

const allReady = {
	files: true,
	search_head: true,
	symbols_head: true,
	git: true,
};

type Script = (index: number, signal: AbortSignal | undefined) => unknown;

function scripted(script: Script) {
	const calls: Array<{
		toolNames: string[];
		signal: AbortSignal | undefined;
		prompt: string;
	}> = [];
	const model = new MockLanguageModelV3({
		doGenerate: async (options) => {
			calls.push({
				toolNames: (options.tools ?? []).map((t) => t.name),
				signal: options.abortSignal,
				prompt: JSON.stringify(options.prompt),
			});
			return (await script(calls.length - 1, options.abortSignal)) as never;
		},
	});
	return { model, calls };
}

async function runLoop(
	model: MockLanguageModelV3,
	over: Partial<ToolAgentArgs> & { env?: Partial<ToolEnv> } = {},
) {
	const { env, ...rest } = over;
	const tools = createReviewerTools(await toolEnv(env));
	const result = await runToolAgent({
		model,
		skillPath: "code-reviewer.md",
		messages: [{ role: "user", content: "review" }],
		tools,
		ready: () => allReady,
		deadlineAtMs: 10_000_000,
		schema: ModelReviewSchema,
		now: () => 0,
		...rest,
	});
	return { result, tools };
}

const overloaded = () =>
	new APICallError({
		message: "overloaded",
		url: "x",
		requestBodyValues: {},
		statusCode: 529,
		isRetryable: true,
	});

const until = async (done: () => boolean) => {
	while (!done()) await new Promise((r) => setImmediate(r));
};

describe("runToolAgent", () => {
	it("turns tools off once the time left drops under the reserve", async () => {
		let t = 0;
		const { model, calls } = scripted((i) => {
			if (i === 0) {
				t = 900_000;
				return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
			}
			return answerStep(finalText("free text"));
		});
		const { result } = await runLoop(model, {
			deadlineAtMs: 1_000_000,
			now: () => t,
		});
		expect(calls[0]?.toolNames).toContain("read_file");
		expect(calls[1]?.toolNames).toEqual([]);
		expect(result.exhausted).toBe("deadline");
		expect(result.steps).toBe(2);
	});

	it("makes the twelfth step tool-free", async () => {
		const { model, calls } = scripted((_i) =>
			(calls.at(-1)?.toolNames.length ?? 0) > 0
				? toolStep(["read_file", { path: "a.ts", ref: "head" }])
				: answerStep(finalText("free text")),
		);
		const { result } = await runLoop(model);
		expect(calls).toHaveLength(MAX_STEPS);
		expect(calls.at(-1)?.toolNames).toEqual([]);
		expect(calls[MAX_STEPS - 2]?.toolNames).toContain("read_file");
		expect(result.exhausted).toBe("steps");
	});

	it("runs one tool-free call when it starts under the reserve plus 30s", async () => {
		const { model, calls } = scripted(() => answerStep(finalText("free text")));
		const { result } = await runLoop(model, {
			deadlineAtMs: FINAL_RESERVE_MS + 29_000,
		});
		expect(calls).toHaveLength(1);
		expect(calls[0]?.toolNames).toEqual([]);
		expect(result.exhausted).toBe("deadline");
		expect(result.steps).toBe(1);
	});

	it("keeps tools on when it starts with exactly the reserve plus 30s", async () => {
		const { model, calls } = scripted(() => answerStep(finalText("free text")));
		const { result } = await runLoop(model, {
			deadlineAtMs: FINAL_RESERVE_MS + 30_000,
		});
		expect(calls[0]?.toolNames).toContain("read_file");
		expect(result.exhausted).toBeUndefined();
	});

	it("keeps an unverified marker in the evidence and counts it", async () => {
		const { model } = scripted(() =>
			answerStep(finalText("unverified: whether callers pass null")),
		);
		const { result } = await runLoop(model);
		expect(result.review.general_findings[0]?.evidence).toBe(
			"unverified: whether callers pass null",
		);
		expect(result.run.unverified).toBe(1);
		expect(result.run.cited).toBe(0);
	});

	it("marks every finding as having passed the evidence check", async () => {
		const { model } = scripted(() => answerStep(finalText("plain reasoning")));
		const { result } = await runLoop(model);
		expect(
			result.review.general_findings.every((f) => f.evidenceChecked === true),
		).toBe(true);
	});

	it("checks cited evidence against the call that returned it", async () => {
		const { model } = scripted((i) =>
			i === 0
				? toolStep(["read_file", { path: "a.ts", ref: "head" }])
				: answerStep(
						finalText(
							'read_file("a.ts", head): a.ts:1-2',
							'read_file("a.ts", head): a.ts:9',
							"plain reasoning",
						),
					),
		);
		const { result } = await runLoop(model);
		const evidence = result.review.general_findings.map((f) => f.evidence);
		expect(evidence).toEqual([
			'read_file("a.ts", head): a.ts:1-2',
			"unverified: citation not found in call",
			"plain reasoning",
		]);
		expect(result.run).toMatchObject({
			findings: 3,
			cited: 1,
			unverified: 1,
			steps: 2,
		});
		expect(result.run.calls.read_file?.n).toBe(1);
		expect(result.run.calls.read_file?.bytes).toBeGreaterThan(0);
		expect(result.run.modelMs).toHaveLength(2);
		expect(result.run.toolMs).toHaveLength(2);
	});

	it("cannot pass the call cap with parallel calls in one step", async () => {
		const readA = ["read_file", { path: "a.ts", ref: "head" }] as [
			string,
			object,
		];
		const { model, calls } = scripted((i) =>
			i === 0
				? toolStep(readA, readA, readA, readA, readA)
				: answerStep(finalText("free text")),
		);
		const { result, tools } = await runLoop(model, { env: { maxCalls: 2 } });
		const rejected = calls[1]?.prompt.match(/calls_exhausted/g) ?? [];
		expect(rejected).toHaveLength(3);
		expect(result.run.calls.read_file?.n).toBe(5);
		expect(tools.exhausted()).toBe(true);
		expect(calls[1]?.toolNames).toEqual([]);
		expect(result.exhausted).toBe("calls");
	});

	describe("model timeouts", () => {
		const hang = (release: Promise<unknown>, signal?: AbortSignal) =>
			new Promise((resolve, reject) => {
				signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
				void release.then(resolve);
			});

		beforeEach(() => {
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		});

		it("gives the final step a 15s floor once the deadline has passed", async () => {
			let release: (v: unknown) => void = () => {};
			const gate = new Promise((r) => {
				release = r;
			});
			const { model, calls } = scripted((_i, signal) =>
				hang(gate, signal).then(() => answerStep(finalText("free text"))),
			);
			const pending = runLoop(model, { deadlineAtMs: -50_000 });
			const rejected = expect(pending).rejects.toThrow();
			await until(() => calls.length >= 1);
			await vi.advanceTimersByTimeAsync(15_000 - 1);
			expect(calls[0]?.signal?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(calls[0]?.signal?.aborted).toBe(true);
			release(undefined);
			await rejected;
		});

		it("gives the final step only the time left before the deadline when that is under the reserve", async () => {
			let release: (v: unknown) => void = () => {};
			const gate = new Promise((r) => {
				release = r;
			});
			const { model, calls } = scripted((_i, signal) =>
				hang(gate, signal).then(() => answerStep(finalText("free text"))),
			);
			const pending = runLoop(model, { deadlineAtMs: 40_000 });
			const rejected = expect(pending).rejects.toThrow();
			await until(() => calls.length >= 1);
			await vi.advanceTimersByTimeAsync(40_000 - 1);
			expect(calls[0]?.signal?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(calls[0]?.signal?.aborted).toBe(true);
			release(undefined);
			await rejected;
		});

		it("caps the final step at the reserve when the deadline is further away", async () => {
			let release: (v: unknown) => void = () => {};
			const gate = new Promise((r) => {
				release = r;
			});
			const { model, calls } = scripted((_i, signal) =>
				hang(gate, signal).then(() => answerStep(finalText("free text"))),
			);
			const pending = runLoop(model, {
				deadlineAtMs: FINAL_RESERVE_MS + 29_000,
			});
			const rejected = expect(pending).rejects.toThrow();
			await until(() => calls.length >= 1);
			await vi.advanceTimersByTimeAsync(FINAL_RESERVE_MS - 1);
			expect(calls[0]?.signal?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(calls[0]?.signal?.aborted).toBe(true);
			release(undefined);
			await rejected;
		});

		it("gives a tool step the time left before the reserve", async () => {
			let release: (v: unknown) => void = () => {};
			const gate = new Promise((r) => {
				release = r;
			});
			const { model, calls } = scripted((_i, signal) =>
				hang(gate, signal).then(() => answerStep(finalText("free text"))),
			);
			const pending = runLoop(model, {
				deadlineAtMs: FINAL_RESERVE_MS + 200_000,
			});
			await until(() => calls.length >= 1);
			await vi.advanceTimersByTimeAsync(199_999);
			expect(calls[0]?.signal?.aborted).toBe(false);
			release(undefined);
			const { result } = await pending;
			expect(result.review.general_findings).toHaveLength(1);
		});

		it("sums usage across the finished steps and the tool-free fallback", async () => {
			const gate = new Promise(() => {});
			const { model } = scripted((i, signal) => {
				if (i === 0) {
					return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
				}
				if (i === 1) return hang(gate, signal);
				return answerStep(finalText("free text"));
			});
			const pending = runLoop(model, {
				deadlineAtMs: FINAL_RESERVE_MS + 200_000,
			});
			await until(() => model.doGenerateCalls.length >= 2);
			await vi.advanceTimersByTimeAsync(200_000);
			const { result } = await pending;
			expect(result.usage.inputTokens).toBe(20);
			expect(result.usage.outputTokens).toBe(10);
		});

		it("retries a retryable failure once and bounds it by the time left before the reserve", async () => {
			let t = 0;
			const { model, calls } = scripted((i, signal) => {
				if (i === 0) {
					t = 150_000;
					throw new APICallError({
						message: "overloaded",
						url: "x",
						requestBodyValues: {},
						statusCode: 529,
						isRetryable: true,
					});
				}
				if (i === 1) return hang(new Promise(() => {}), signal);
				return answerStep(finalText("free text"));
			});
			const pending = runLoop(model, {
				deadlineAtMs: FINAL_RESERVE_MS + 200_000,
				now: () => t,
				sleep: async () => {},
			});
			const settled = pending.catch(() => undefined);
			await until(() => calls.length >= 2);
			await vi.advanceTimersByTimeAsync(49_999);
			expect(calls[1]?.signal?.aborted).toBe(false);
			await vi.advanceTimersByTimeAsync(1);
			expect(calls[1]?.signal?.aborted).toBe(true);
			await settled;
			expect(calls).toHaveLength(3);
		});

		it("keeps earlier steps' tool results in the fallback after a retry", async () => {
			const read = ["read_file", { path: "a.ts", ref: "head" }] as [
				string,
				object,
			];
			const { model, calls } = scripted((i, signal) => {
				if (i === 0 || i === 2) return toolStep(read);
				if (i === 1) {
					throw new APICallError({
						message: "overloaded",
						url: "x",
						requestBodyValues: {},
						statusCode: 529,
						isRetryable: true,
					});
				}
				if (i === 3) return hang(new Promise(() => {}), signal);
				return answerStep(finalText("free text"));
			});
			const pending = runLoop(model, {
				deadlineAtMs: FINAL_RESERVE_MS + 200_000,
				sleep: async () => {},
			});
			await until(() => calls.length >= 4);
			await vi.advanceTimersByTimeAsync(200_000);
			const { result } = await pending;
			expect(calls).toHaveLength(5);
			expect(calls[4]?.toolNames).toEqual([]);
			expect(calls[4]?.prompt.match(/"type":"tool-result"/g)).toHaveLength(2);
			expect(result.steps).toBe(3);
		});

		it("does not retry a non-retryable failure", async () => {
			const { model, calls } = scripted(() => {
				throw new APICallError({
					message: "bad request",
					url: "x",
					requestBodyValues: {},
					statusCode: 400,
					isRetryable: false,
				});
			});
			await expect(runLoop(model)).rejects.toThrow("bad request");
			expect(calls).toHaveLength(1);
		});

		it("reports the usage of finished steps on the error a later step throws", async () => {
			const { model } = scripted((i) => {
				if (i === 0)
					return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
				throw new APICallError({
					message: "bad request",
					url: "x",
					requestBodyValues: {},
					statusCode: 400,
					isRetryable: false,
				});
			});
			const err = await runLoop(model).catch((e: unknown) => e);
			expect(usageFromError(err)).toEqual({
				promptTokens: 10,
				completionTokens: 5,
				cachedPromptTokens: 0,
			});
		});

		it("counts the last step once when its output is truncated and fails to parse", async () => {
			const { model } = scripted((i) =>
				i === 0
					? toolStep(["read_file", { path: "a.ts", ref: "head" }])
					: {
							...answerStep('{"event": "COMM'),
							finishReason: { unified: "length" as const, raw: "max_tokens" },
						},
			);
			const err = await runLoop(model).catch((e: unknown) => e);
			expect(usageFromError(err)).toEqual({
				promptTokens: 20,
				completionTokens: 10,
				cachedPromptTokens: 0,
			});
		});

		it("waits 1500ms before the single retry", async () => {
			const sleep = vi.fn(async (_ms: number) => {});
			const { model, calls } = scripted((i) => {
				if (i === 0) throw overloaded();
				return answerStep(finalText("free text"));
			});
			const { result } = await runLoop(model, { sleep });
			expect(sleep).toHaveBeenCalledTimes(1);
			expect(sleep.mock.calls[0]?.[0]).toBe(1_500);
			expect(calls).toHaveLength(2);
			expect(result.run.retries).toBe(1);
		});

		it("never waits past the time left before the reserve", async () => {
			const sleep = vi.fn(async (_ms: number) => {});
			const { model } = scripted((i) => {
				if (i === 0) throw overloaded();
				return answerStep(finalText("free text"));
			});
			await runLoop(model, { sleep, deadlineAtMs: FINAL_RESERVE_MS + 700 });
			expect(sleep.mock.calls[0]?.[0]).toBe(700);
		});

		it("reports zero retries when nothing was retried", async () => {
			const { model } = scripted(() => answerStep(finalText("free text")));
			const { result } = await runLoop(model);
			expect(result.run.retries).toBe(0);
		});

		it("does not retry a second retryable failure at the same step", async () => {
			const sleep = vi.fn(async (_ms: number) => {});
			const { model, calls } = scripted((i) => {
				if (i < 2) throw overloaded();
				return answerStep(finalText("free text"));
			});
			await expect(runLoop(model, { sleep })).rejects.toThrow("overloaded");
			expect(calls).toHaveLength(2);
		});

		it("retries at most once per run, even across different steps", async () => {
			const sleep = vi.fn(async (_ms: number) => {});
			const read = ["read_file", { path: "a.ts", ref: "head" }] as [
				string,
				object,
			];
			const { model, calls } = scripted((i) => {
				if (i === 0 || i === 2) return toolStep(read);
				throw overloaded();
			});
			await expect(runLoop(model, { sleep })).rejects.toThrow("overloaded");
			expect(calls).toHaveLength(4);
			expect(sleep).toHaveBeenCalledTimes(1);
		});

		it("skips the retry when the time left is within the reserve", async () => {
			const sleep = vi.fn(async (_ms: number) => {});
			const { model, calls } = scripted((i) => {
				if (i === 0) throw overloaded();
				return answerStep(finalText("free text"));
			});
			await expect(
				runLoop(model, { sleep, deadlineAtMs: FINAL_RESERVE_MS }),
			).rejects.toThrow("overloaded");
			expect(calls).toHaveLength(1);
			expect(sleep).not.toHaveBeenCalled();
		});

		it("stops waiting for the retry when the run is aborted", async () => {
			const controller = new AbortController();
			const { model } = scripted(() => {
				throw overloaded();
			});
			vi.useRealTimers();
			vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
			let sleeping = false;
			const pending = runLoop(model, {
				signal: controller.signal,
				sleep: (ms, signal) => {
					sleeping = true;
					return sleepMs(ms, signal);
				},
			});
			const settled = pending.catch((e: unknown) => e);
			await until(() => sleeping);
			controller.abort();
			const err = await settled;
			expect(err).toMatchObject({ name: "AbortError" });
			expect(vi.getTimerCount()).toBe(0);
		});

		it("counts a failing tool call per tool in the run event", async () => {
			const { model } = scripted((i) =>
				i === 0
					? toolStep(
							["read_file", { path: "missing-1.ts", ref: "head" }],
							["read_file", { path: "missing-2.ts", ref: "head" }],
						)
					: answerStep(finalText("free text")),
			);
			const { result } = await runLoop(model);
			expect(result.run.calls.read_file?.n).toBe(2);
			expect(result.run.calls.read_file?.errors).toBe(2);
		});

		it("does not count a successful tool call as an error", async () => {
			const { model } = scripted((i) =>
				i === 0
					? toolStep(["read_file", { path: "a.ts", ref: "head" }])
					: answerStep(finalText("free text")),
			);
			const { result } = await runLoop(model);
			expect(result.run.calls.read_file).toMatchObject({ n: 1, errors: 0 });
		});

		it("turns tools off when the time before the reserve is 14_999ms", async () => {
			let t = 0;
			const { model, calls } = scripted((i) => {
				if (i === 0) {
					t = 1_000_000 - FINAL_RESERVE_MS - 14_999;
					return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
				}
				return answerStep(finalText("free text"));
			});
			await runLoop(model, { deadlineAtMs: 1_000_000, now: () => t });
			expect(calls[1]?.toolNames).toEqual([]);
		});

		it("keeps tools on when the time before the reserve is 15_000ms", async () => {
			let t = 0;
			const { model, calls } = scripted((i) => {
				if (i === 0) {
					t = 1_000_000 - FINAL_RESERVE_MS - 15_000;
					return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
				}
				return answerStep(finalText("free text"));
			});
			await runLoop(model, { deadlineAtMs: 1_000_000, now: () => t });
			expect(calls[1]?.toolNames).toContain("read_file");
		});

		it("sums cache and reasoning tokens across steps, one of which omits the details", async () => {
			const { model } = scripted((i) =>
				i === 0
					? {
							...toolStep(["read_file", { path: "a.ts", ref: "head" }]),
							usage: {
								inputTokens: {
									total: 10,
									noCache: 6,
									cacheRead: 4,
									cacheWrite: 2,
								},
								outputTokens: { total: 5, text: 3, reasoning: 2 },
							},
						}
					: {
							...answerStep(finalText("free text")),
							usage: {
								inputTokens: { total: 7 },
								outputTokens: { total: 4 },
							},
						},
			);
			const { result } = await runLoop(model);
			expect(result.usage.inputTokens).toBe(17);
			expect(result.usage.inputTokenDetails.cacheReadTokens).toBe(4);
			expect(result.usage.inputTokenDetails.cacheWriteTokens).toBe(2);
			expect(result.usage.outputTokenDetails.reasoningTokens).toBe(2);
		});

		it("marks a citation-shaped line unverified when no tool was called", async () => {
			const { model } = scripted(() =>
				answerStep(finalText('read_file("a.ts", head): a.ts:1-3')),
			);
			const { result } = await runLoop(model);
			expect(result.run.unverified).toBe(1);
			expect(result.run.cited).toBe(0);
			expect(result.review.general_findings[0]?.evidence).toMatch(
				/^unverified:/,
			);
		});

		it("leaves no timer behind after a rejected run", async () => {
			const { model } = scripted(() => {
				throw new APICallError({
					message: "bad request",
					url: "x",
					requestBodyValues: {},
					statusCode: 400,
					isRetryable: false,
				});
			});
			await expect(runLoop(model)).rejects.toThrow("bad request");
			expect(vi.getTimerCount()).toBe(0);
		});

		it("leaves no timer behind after a successful run", async () => {
			const { model } = scripted(() => answerStep(finalText("free text")));
			await runLoop(model);
			expect(vi.getTimerCount()).toBe(0);
		});

		it("answers tool-free from finished steps when a tool step times out", async () => {
			const gate = new Promise(() => {});
			const { model, calls } = scripted((i, signal) => {
				if (i === 0) {
					return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
				}
				if (i === 1) return hang(gate, signal);
				return answerStep(finalText("free text"));
			});
			const pending = runLoop(model, {
				deadlineAtMs: FINAL_RESERVE_MS + 200_000,
			});
			await until(() => calls.length >= 2);
			await vi.advanceTimersByTimeAsync(200_000);
			const { result } = await pending;
			expect(calls).toHaveLength(3);
			expect(calls[2]?.toolNames).toEqual([]);
			expect(result.exhausted).toBe("deadline");
			expect(result.steps).toBe(2);
			expect(vi.getTimerCount()).toBe(0);
		});
	});
});

describe("runAgent with the tool loop", () => {
	const selection = {
		provider: "anthropic",
		model: "claude-sonnet-5-5",
	} as const;

	it("makes the single diff-only call when the flag is off, even with tools", async () => {
		const { model, calls } = scripted(() => answerStep(finalText("free text")));
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
		});
		expect(out.status).toBe("ok");
		expect(calls).toHaveLength(1);
		expect(calls[0]?.toolNames).toEqual([]);
		expect(out).not.toHaveProperty("agentRun");
	});

	it("makes the single diff-only call when the flag is on but no tools are given", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const { model, calls } = scripted(() => answerStep(finalText("free text")));
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "");
		expect(out.status).toBe("ok");
		expect(calls).toHaveLength(1);
		expect(out).not.toHaveProperty("agentRun");
	});

	it("runs a tool-using agent end to end and returns checked findings and the run event", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const { model, calls } = scripted((i) =>
			i === 0
				? toolStep(["read_file", { path: "a.ts", ref: "head" }])
				: answerStep(finalText('read_file("a.ts", head): a.ts:1-3')),
		);
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
			deadline: { atMs: Date.now() + 600_000 },
		});
		expect(out.status).toBe("ok");
		if (out.status !== "ok") return;
		expect(out.review.general_findings[0]?.evidence).toBe(
			'read_file("a.ts", head): a.ts:1-3',
		);
		expect(out.agentRun).toMatchObject({
			skillPath: "code-reviewer.md",
			steps: 2,
			findings: 1,
			cited: 1,
			unverified: 0,
		});
		expect(out.usage.promptTokens).toBe(20);
		expect(calls).toHaveLength(2);
	});

	it("keeps the usage of finished steps on the error outcome when a later step fails", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const { model } = scripted((i) => {
			if (i === 0)
				return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
			throw new APICallError({
				message: "bad request",
				url: "x",
				requestBodyValues: {},
				statusCode: 400,
				isRetryable: false,
			});
		});
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
			deadline: { atMs: Date.now() + 600_000 },
		});
		expect(out.status).toBe("error");
		if (out.status !== "error") return;
		expect(out.usage).toMatchObject({ promptTokens: 10, completionTokens: 5 });
	});

	it.each([
		["rate_limited", "too many requests"],
		["quota_exhausted", "insufficient_quota"],
	])("keeps the usage of finished steps on the %s outcome", async (status, message) => {
		REVIEWER_TUNING.toolLoop = true;
		const { model } = scripted((i) => {
			if (i === 0) {
				return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
			}
			throw new APICallError({
				message,
				url: "x",
				requestBodyValues: {},
				statusCode: 429,
				isRetryable: false,
			});
		});
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
			deadline: { atMs: Date.now() + 600_000 },
		});
		expect(out.status).toBe(status);
		if (out.status !== "rate_limited" && out.status !== "quota_exhausted") {
			return;
		}
		expect(out.usage).toMatchObject({ promptTokens: 10, completionTokens: 5 });
	});

	it("tells a no-checkout agent that read_file is the only tool and nothing will appear later", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const { model, calls } = scripted(() => answerStep(finalText()));
		modelRef.current = model;
		const env = await toolEnv();
		await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: { ...env, ws: { ...env.ws, headRoot: "" } },
			deadline: { atMs: Date.now() + 600_000 },
		});
		expect(calls[0]?.prompt).toContain("It is the only tool for this review.");
		expect(calls[0]?.prompt).not.toContain("may appear later");
	});

	it("tells the model to mark unchecked leads as unverified", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const prompts: string[] = [];
		const model = new MockLanguageModelV3({
			doGenerate: async (options) => {
				prompts.push(JSON.stringify(options.prompt));
				return answerStep(finalText("free text")) as never;
			},
		});
		modelRef.current = model;
		await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
		});
		expect(prompts[0]).toContain("unverified: <what you did not check>");
	});

	it("returns skipped when the abort signal fires", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const controller = new AbortController();
		const { model } = scripted(
			(_i, signal) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () =>
						reject(new DOMException("aborted", "AbortError")),
					);
					controller.abort();
				}),
		);
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
			abortSignal: controller.signal,
		});
		expect(out).toEqual({ status: "skipped", skillPath: "code-reviewer.md" });
	});

	it("keeps the usage of finished steps on the skipped outcome when aborted mid-run", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const flush = new AbortController();
		const { model } = scripted((i, signal) => {
			if (i === 0) {
				return toolStep(["read_file", { path: "a.ts", ref: "head" }]);
			}
			return new Promise((_resolve, reject) => {
				signal?.addEventListener("abort", () =>
					reject(new DOMException("aborted", "AbortError")),
				);
				flush.abort();
			});
		});
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
			deadline: { atMs: Date.now() + 600_000 },
			flush: flush.signal,
		});
		expect(out).toMatchObject({ status: "skipped" });
		if (out.status !== "skipped") return;
		expect(out.usage?.promptTokens).toBeGreaterThan(0);
	});

	it.each([
		["with the tool loop", true],
		["without the tool loop", false],
	])("returns skipped when the flush signal fires %s", async (_name, loop) => {
		REVIEWER_TUNING.toolLoop = loop;
		const flush = new AbortController();
		const { model } = scripted(
			(_i, signal) =>
				new Promise((_resolve, reject) => {
					signal?.addEventListener("abort", () =>
						reject(new DOMException("aborted", "AbortError")),
					);
					flush.abort();
				}),
		);
		modelRef.current = model;
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: await toolEnv(),
			flush: flush.signal,
		});
		expect(out).toEqual({ status: "skipped", skillPath: "code-reviewer.md" });
	});

	it("returns skipped when flush arrives while a real tool is running", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const flush = new AbortController();
		const env = await toolEnv({
			blobs: {
				read: () => {
					flush.abort();
					return new Promise(() => {});
				},
			},
		});
		const { model } = scripted(() =>
			toolStep(["read_file", { path: "a.ts", ref: "head" }]),
		);
		modelRef.current = model;
		const started = Date.now();
		const out = await runAgent("code-reviewer.md", "SHARED", selection, "", {
			tools: env,
			flush: flush.signal,
		});
		expect(out).toEqual({ status: "skipped", skillPath: "code-reviewer.md" });
		expect(Date.now() - started).toBeLessThan(5_000);
	});
});

describe("sleepMs", () => {
	beforeEach(() => {
		vi.useFakeTimers();
	});

	it("resolves after the delay and leaves no timer", async () => {
		const done = vi.fn();
		const pending = sleepMs(1_500).then(done);
		await vi.advanceTimersByTimeAsync(1_499);
		expect(done).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await pending;
		expect(done).toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("rejects with AbortError when aborted mid-sleep and clears its timer", async () => {
		const controller = new AbortController();
		const pending = sleepMs(1_500, controller.signal);
		const settled = pending.catch((e: unknown) => e);
		controller.abort();
		expect(await settled).toMatchObject({ name: "AbortError" });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("rejects with AbortError when the signal is already aborted", async () => {
		const controller = new AbortController();
		controller.abort();
		await expect(sleepMs(1_500, controller.signal)).rejects.toMatchObject({
			name: "AbortError",
		});
		expect(vi.getTimerCount()).toBe(0);
	});

	it("removes its abort listener after resolving", async () => {
		const controller = new AbortController();
		const remove = vi.spyOn(controller.signal, "removeEventListener");
		const pending = sleepMs(10, controller.signal);
		await vi.advanceTimersByTimeAsync(10);
		await pending;
		expect(remove).toHaveBeenCalledWith("abort", expect.any(Function));
	});
});
