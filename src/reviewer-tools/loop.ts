import { APICallError, type LanguageModelV3 } from "@ai-sdk/provider";
import {
	generateText,
	type LanguageModelUsage,
	type ModelMessage,
	Output,
	stepCountIs,
	type ToolSet,
	wrapLanguageModel,
} from "ai";
import { attachFinishedUsage } from "../agent-failure.js";
import type { ModelReview, ModelReviewSchema } from "../review.js";
import { checkEvidence, UNVERIFIED_LEAD } from "./evidence.js";
import type { CallLedger } from "./ledger.js";
import type { createReviewerTools, Readiness } from "./tool-set.js";

export const AGENT_DEADLINE_MS = 600_000;
export const FINAL_RESERVE_MS = 120_000;
const MIN_FINAL_STEP_MS = 15_000;
export const MAX_STEPS = 12;
const MIN_TOOL_WINDOW_MS = 30_000;
const MIN_TOOL_STEP_MS = 15_000;
const RETRY_DELAY_MS = 1_500;

export type ExhaustedReason = "deadline" | "steps" | "calls";

export interface AgentRunEvent {
	skillPath: string;
	steps: number;
	modelMs: number[];
	toolMs: number[];
	calls: Record<
		string,
		{ n: number; ms: number; bytes: number; errors: number }
	>;
	retries: number;
	exhausted?: ExhaustedReason;
	findings: number;
	cited: number;
	unverified: number;
}

type ReviewerTools = ReturnType<typeof createReviewerTools>;

export interface ToolAgentResult {
	review: ModelReview;
	steps: number;
	exhausted?: ExhaustedReason;
	run: Omit<AgentRunEvent, "skillPath">;
	usage: LanguageModelUsage;
	providerMetadata: Awaited<
		ReturnType<typeof generateText>
	>["providerMetadata"];
	headers: Record<string, string> | undefined;
}

export interface ToolAgentArgs {
	skillPath: string;
	model: LanguageModelV3;
	messages: ModelMessage[];
	tools: ReviewerTools;
	ready: () => Readiness;
	deadlineAtMs: number;
	schema: typeof ModelReviewSchema;
	now?: (() => number) | undefined;
	sleep?: ((ms: number, signal?: AbortSignal) => Promise<void>) | undefined;
	signal?: AbortSignal | undefined;
	maxOutputTokens?: number | undefined;
	providerOptions?:
		| Parameters<typeof generateText>[0]["providerOptions"]
		| undefined;
}

const sum = (a?: number, b?: number) =>
	a === undefined && b === undefined ? undefined : (a ?? 0) + (b ?? 0);

function addUsage(
	a: LanguageModelUsage,
	b: LanguageModelUsage,
): LanguageModelUsage {
	return {
		inputTokens: sum(a.inputTokens, b.inputTokens),
		outputTokens: sum(a.outputTokens, b.outputTokens),
		totalTokens: sum(a.totalTokens, b.totalTokens),
		inputTokenDetails: {
			noCacheTokens: sum(
				a.inputTokenDetails?.noCacheTokens,
				b.inputTokenDetails?.noCacheTokens,
			),
			cacheReadTokens: sum(
				a.inputTokenDetails?.cacheReadTokens,
				b.inputTokenDetails?.cacheReadTokens,
			),
			cacheWriteTokens: sum(
				a.inputTokenDetails?.cacheWriteTokens,
				b.inputTokenDetails?.cacheWriteTokens,
			),
		},
		outputTokenDetails: {
			textTokens: sum(
				a.outputTokenDetails?.textTokens,
				b.outputTokenDetails?.textTokens,
			),
			reasoningTokens: sum(
				a.outputTokenDetails?.reasoningTokens,
				b.outputTokenDetails?.reasoningTokens,
			),
		},
	};
}

function raceAbort<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
	if (!signal) return work;
	work.catch(() => undefined);
	return new Promise<T>((resolve, reject) => {
		const abort = () => {
			reject(new DOMException("aborted", "AbortError"));
		};
		if (signal.aborted) {
			abort();
			return;
		}
		signal.addEventListener("abort", abort, { once: true });
		work.then(resolve, reject).finally(() => {
			signal.removeEventListener("abort", abort);
		});
	});
}

export function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise<void>((resolve, reject) => {
		const abort = () => {
			clearTimeout(timer);
			reject(new DOMException("aborted", "AbortError"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", abort);
			resolve();
		}, ms);
		if (signal?.aborted) {
			abort();
			return;
		}
		signal?.addEventListener("abort", abort, { once: true });
	});
}

function isToolErrorResult(out: unknown): boolean {
	if (typeof out !== "string") return false;
	const start = out.indexOf("\n");
	const end = out.lastIndexOf("\n");
	if (start < 0 || end <= start) return false;
	try {
		const parsed: unknown = JSON.parse(out.slice(start + 1, end));
		return (
			typeof parsed === "object" &&
			parsed !== null &&
			typeof (parsed as { error?: unknown }).error === "string" &&
			typeof (parsed as { message?: unknown }).message === "string"
		);
	} catch {
		return false;
	}
}

const retryable = (err: unknown) =>
	APICallError.isInstance(err) && err.isRetryable;

function isAbortError(err: unknown): boolean {
	return err instanceof Error && err.name === "AbortError";
}

function checkFindings(
	review: ModelReview,
	ledger: CallLedger,
	callIds: string[],
): { review: ModelReview; cited: number; unverified: number } {
	let cited = 0;
	let unverified = 0;
	const check = (evidence: string): string => {
		const verified = callIds
			.map((id) => checkEvidence(evidence, id, ledger))
			.find((checked) => checked.verified === true);
		const checked = verified ?? checkEvidence(evidence, undefined, ledger);
		if (checked.verified === true) cited += 1;
		else if (checked.verified === false || UNVERIFIED_LEAD.test(evidence)) {
			unverified += 1;
		}
		return checked.evidence;
	};
	const out: ModelReview = {
		...review,
		general_findings: review.general_findings.map((f) => ({
			...f,
			evidence: check(f.evidence),
			evidenceChecked: true as const,
		})),
		inline_comments: review.inline_comments.map((f) => ({
			...f,
			evidence: check(f.evidence),
			evidenceChecked: true as const,
		})),
	};
	return { review: out, cited, unverified };
}

/**
 * Run one agent through the tool loop: `generateText` with structured output, tools offered only
 * while their head capability is ready, and tools switched off once the time before the reserve
 * is short, the 12-step ceiling is reached on its last step, or the call cap is spent. The
 * final step always runs tool-free, with the time left before the deadline (at least 15s, at most the reserve) as its model timeout. An agent that starts
 * with less than the reserve plus 30s makes one tool-free call. The step timer bounds the model
 * call only, not the tools: each tool has its own 30s timeout. A model call that outlives the time
 * left before the reserve is cut off and answered tool-free from the steps that finished. A
 * retryable API failure is retried once, after a short delay that never runs past the reserve.
 * Each finding's evidence line is checked against the call ledger.
 */
export async function runToolAgent(
	args: ToolAgentArgs,
): Promise<ToolAgentResult> {
	const now = args.now ?? Date.now;
	const sleep = args.sleep ?? sleepMs;
	const { tools, deadlineAtMs } = args;
	const startedLate =
		deadlineAtMs - now() < FINAL_RESERVE_MS + MIN_TOOL_WINDOW_MS;
	let exhausted: ExhaustedReason | undefined = startedLate
		? "deadline"
		: undefined;

	const modelMs: number[] = [];
	const toolMs: number[] = [];
	const calls: AgentRunEvent["calls"] = {};
	const callIds: string[] = [];
	let completed = 0;
	let stepStart = now();
	let spans: Array<{ start: number; end: number }> = [];
	let stepTimeoutMs = FINAL_RESERVE_MS;
	let stepTimedOut = false;
	let stepController = new AbortController();
	let usage: LanguageModelUsage = {
		inputTokens: undefined,
		outputTokens: undefined,
		totalTokens: undefined,
		inputTokenDetails: {
			noCacheTokens: undefined,
			cacheReadTokens: undefined,
			cacheWriteTokens: undefined,
		},
		outputTokenDetails: { textTokens: undefined, reasoningTokens: undefined },
	};
	let checked: ReturnType<typeof checkFindings> | undefined;
	let lastStepToolFree = startedLate;
	let timer: ReturnType<typeof setTimeout> | undefined;
	let accumulated: ModelMessage[] = [];
	let closed = false;
	let retries = 0;

	const model = wrapLanguageModel({
		model: args.model,
		middleware: {
			specificationVersion: "v3",
			transformParams: async ({ params }) => ({
				...params,
				abortSignal: params.abortSignal
					? AbortSignal.any([params.abortSignal, stepController.signal])
					: stepController.signal,
			}),
			wrapGenerate: async ({ doGenerate }) => {
				try {
					return await doGenerate();
				} finally {
					clearTimeout(timer);
				}
			},
		},
	});

	const timed = Object.fromEntries(
		Object.entries(tools.tools).map(([name, def]) => [
			name,
			{
				...def,
				execute: async (input: never, options: never) => {
					const start = now();
					let bytes = 0;
					let failed = false;
					try {
						const out = await def.execute?.(input, options);
						if (typeof out === "string") bytes = Buffer.byteLength(out);
						failed = isToolErrorResult(out);
						return out;
					} finally {
						const end = now();
						spans.push({ start, end });
						const entry = calls[name] ?? { n: 0, ms: 0, bytes: 0, errors: 0 };
						calls[name] = entry;
						entry.n += 1;
						if (failed) entry.errors += 1;
						entry.ms += end - start;
						entry.bytes += bytes;
					}
				},
			},
		]),
	) as ToolSet;

	async function runSteps(messages: ModelMessage[], toolFree: boolean) {
		const base = accumulated;
		return generateText({
			model,
			messages,
			tools: timed,
			output: Output.object({ schema: args.schema }),
			stopWhen: stepCountIs(toolFree ? 1 : MAX_STEPS - completed),
			...(args.maxOutputTokens === undefined
				? {}
				: { maxOutputTokens: args.maxOutputTokens }),
			maxRetries: 0,
			...(args.providerOptions === undefined
				? {}
				: { providerOptions: args.providerOptions }),
			...(args.signal === undefined ? {} : { abortSignal: args.signal }),
			prepareStep: () => {
				if (closed) return { activeTools: [] };
				clearTimeout(timer);
				stepTimedOut = false;
				const beforeReserve = deadlineAtMs - now() - FINAL_RESERVE_MS;
				let reason: ExhaustedReason | undefined;
				if (toolFree || startedLate) reason = exhausted ?? "deadline";
				else if (beforeReserve < MIN_TOOL_STEP_MS) reason = "deadline";
				else if (completed >= MAX_STEPS - 1) reason = "steps";
				else if (tools.exhausted()) reason = "calls";
				lastStepToolFree = reason !== undefined;
				stepStart = now();
				spans = [];
				stepTimeoutMs = reason
					? Math.min(
							FINAL_RESERVE_MS,
							Math.max(deadlineAtMs - now(), MIN_FINAL_STEP_MS),
						)
					: beforeReserve;
				stepController = new AbortController();
				timer = setTimeout(() => {
					stepTimedOut = true;
					stepController.abort();
				}, stepTimeoutMs);
				if (reason) {
					exhausted ??= reason;
					return { activeTools: [] };
				}
				return { activeTools: tools.activeTools(args.ready()) };
			},
			onStepFinish: (step) => {
				if (closed) return;
				const total = now() - stepStart;
				const tool = spans.length
					? Math.max(...spans.map((s) => s.end)) -
						Math.min(...spans.map((s) => s.start))
					: 0;
				toolMs.push(tool);
				modelMs.push(Math.max(0, total - tool));
				completed += 1;
				usage = addUsage(usage, step.usage);
				accumulated = [...base, ...step.response.messages];
				for (const call of step.toolCalls) callIds.push(call.toolCallId);
			},
		});
	}

	const event = (): Omit<AgentRunEvent, "skillPath"> => ({
		steps: completed,
		modelMs,
		toolMs,
		calls,
		retries,
		...(exhausted && { exhausted }),
		findings: checked
			? checked.review.general_findings.length +
				checked.review.inline_comments.length
			: 0,
		cited: checked?.cited ?? 0,
		unverified: checked?.unverified ?? 0,
	});

	try {
		let messages = args.messages;
		let toolFree = startedLate;
		let result: Awaited<ReturnType<typeof runSteps>> | undefined;
		while (result === undefined) {
			try {
				result = await raceAbort(runSteps(messages, toolFree), args.signal);
			} catch (error) {
				if (args.signal?.aborted) throw error;
				if (stepTimedOut && !lastStepToolFree && isAbortError(error)) {
					exhausted ??= "deadline";
					toolFree = true;
				} else if (
					retryable(error) &&
					retries === 0 &&
					deadlineAtMs - now() > FINAL_RESERVE_MS
				) {
					retries = 1;
					await sleep(
						Math.min(RETRY_DELAY_MS, deadlineAtMs - now() - FINAL_RESERVE_MS),
						args.signal,
					);
				} else {
					throw error;
				}
				messages = [...args.messages, ...accumulated];
			} finally {
				clearTimeout(timer);
			}
		}

		checked = checkFindings(result.output, tools.ledger, callIds);
		return {
			review: checked.review,
			steps: completed,
			...(exhausted && { exhausted }),
			run: event(),
			usage,
			providerMetadata: result.providerMetadata,
			headers: result.response.headers as Record<string, string> | undefined,
		};
	} catch (error) {
		attachFinishedUsage(error, {
			inputTokens: usage.inputTokens,
			outputTokens: usage.outputTokens,
			cacheReadTokens: usage.inputTokenDetails?.cacheReadTokens,
		});
		throw error;
	} finally {
		closed = true;
		clearTimeout(timer);
		console.log("agent_run", { skillPath: args.skillPath, ...event() });
	}
}
