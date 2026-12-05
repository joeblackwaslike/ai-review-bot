import { randomBytes } from "node:crypto";
import { type ToolSet, tool } from "ai";
import { z } from "zod";
import {
	type CallLedger,
	createCallLedger,
	type LedgerLocation,
} from "./ledger.js";
import { normalizeRepoPath } from "./paths.js";
import { readFile } from "./read-file.js";
import { search } from "./search.js";
import { isSensitivePath } from "./sensitive-paths.js";
import { findReferences, findSymbol, symbolsOverview } from "./symbols.js";
import type {
	BlobReader,
	SymbolBackend,
	ToolError,
	Workspace,
} from "./types.js";
import { wrapUntrusted } from "./wrap.js";

const DEFAULT_MAX_CALLS = 12;
const DEFAULT_TOOL_TIMEOUT_MS = 30_000;
const MAX_WARMING_REFUNDS = 3;

export interface ToolEnv {
	blobs: BlobReader;
	ws: Workspace;
	symbols: SymbolBackend;
	signal?: AbortSignal;
	onToolError?: (info: {
		tool: string;
		error: string;
		detail?: string;
	}) => void | Promise<void>;
	maxCalls?: number;
	toolTimeoutMs?: number;
	nonce?: () => string;
	ready?: () => Readiness;
	semanticLanguages?: ReadonlySet<string>;
}

export interface Readiness {
	files: boolean;
	search_head: boolean;
	symbols_head: boolean;
}

const ref = z.enum(["base", "head"]);
const paging = {
	offset: z.number().int().min(0).optional(),
	limit: z.number().int().min(1).optional(),
};

const SCHEMAS = {
	read_file: {
		description:
			"Read numbered lines of a file on the base or head side of the PR. Page with offset and limit, or center on a line with around_line and window. Send one pair; if both arrive, around_line wins.",
		schema: z.object({
			path: z.string(),
			ref,
			offset: z.number().optional(),
			limit: z.number().optional(),
			around_line: z.number().int().min(1).optional(),
			window: z.number().int().min(0).optional(),
		}),
	},
	search: {
		description:
			"Search file contents on one side of the PR with ripgrep and return matching lines.",
		schema: z.object({
			pattern: z.string(),
			ref,
			glob: z.string().optional(),
			...paging,
		}),
	},
	symbols_overview: {
		description: "List the declarations in one file.",
		schema: z.object({ path: z.string(), ref, ...paging }),
	},
	find_symbol: {
		description: "Find where a symbol is declared, with its source.",
		schema: z.object({
			name: z.string(),
			ref,
			glob: z.string().optional(),
			...paging,
		}),
	},
	find_references: {
		description: "Find the sites that reference a symbol.",
		schema: z.object({
			name: z.string(),
			ref,
			path: z.string().optional(),
			glob: z.string().optional(),
			...paging,
		}),
	},
} as const;

type ToolName = keyof typeof SCHEMAS;

export const TOOL_NAMES = Object.keys(SCHEMAS) as ToolName[];

export const SYMBOL_TOOL_NAMES: readonly string[] = [
	"symbols_overview",
	"find_symbol",
	"find_references",
];

const FILE_TOOLS: ToolName[] = ["read_file"];
const SEARCH_TOOLS: ToolName[] = ["search"];

interface CallContext {
	readPath?: string;
}

function tracingReader(blobs: BlobReader, ctx: CallContext): BlobReader {
	return {
		async read(ref, path, signal) {
			if (isSensitivePath(path)) return { kind: "missing" };
			const blob = await blobs.read(ref, path, signal);
			if (blob.kind === "text") ctx.readPath = path;
			return blob;
		},
	};
}

const toolError = (
	error: ToolError["error"],
	message: string,
	detail?: string,
): ToolError =>
	detail === undefined ? { error, message } : { error, message, detail };

const errorText = (err: unknown): string =>
	err instanceof Error ? err.message : String(err);

function isToolError(result: unknown): result is ToolError {
	return typeof result === "object" && result !== null && "error" in result;
}

function returnedLocations(
	name: ToolName,
	input: unknown,
	result: unknown,
	readPath: string | undefined,
): LedgerLocation[] {
	if (isToolError(result)) return [];
	const items = (result as { items?: unknown }).items;
	if (!Array.isArray(items)) return [];
	const inputPath = (input as { path?: unknown }).path;
	const requested =
		typeof inputPath === "string" ? normalizeRepoPath(inputPath) : undefined;
	const requestedPath = requested && "ok" in requested ? requested.path : "";
	const filePath = readPath ?? requestedPath;
	const out: LedgerLocation[] = [];
	for (const item of items as Record<string, unknown>[]) {
		if (typeof item.path === "string") {
			const line = typeof item.line === "number" ? item.line : undefined;
			const end = typeof item.end === "number" ? item.end : undefined;
			if (name === "find_symbol" && line !== undefined && end !== undefined) {
				const source = typeof item.source === "string" ? item.source : "";
				const shown = source === "" ? 1 : source.split("\n").length;
				const last = Math.min(end, line + shown - 1);
				for (let n = line; n <= last; n++)
					out.push({ path: item.path, line: n });
			} else {
				out.push({ path: item.path, line });
			}
		} else if (typeof item.n === "number" && filePath !== "") {
			out.push({ path: filePath, line: item.n });
			if (requestedPath !== "" && requestedPath !== filePath) {
				out.push({ path: requestedPath, line: item.n });
			}
		}
	}
	return out;
}

function hasCheckout(ws: Workspace): boolean {
	return ws.headRoot !== "";
}

/**
 * Build the reviewer tool set. Each execute counts the call before running it, races a per-call
 * timer, records the returned path and line pairs in the ledger, and returns the JSON result
 * wrapped by `wrapUntrusted`. `activeTools(ready)` lists the tools whose head capability is ready
 * and is empty once the call cap is spent; `exhausted()` reports that state. A call to a tool that
 * is not available (no checkout, or not ready per `env.ready`) returns `bad_args` without using
 * the cap.
 *
 * A timeout on a `ref: "base"` call is reported as `warming_up` and refunded, because the base
 * worktree build may be what ran long; the tradeoff is that a genuinely hung base-side tool also
 * reads as warming_up, so the model may retry it. Head-side timeouts return `timeout` and count.
 * Two parallel warming_up results both refund, so the cap can be under-used, never exceeded. At most three refunds are given per set; later warming_up results count.
 *
 * The per-call timer aborts the signal handed to search and the symbol tools, but BlobReader and
 * SymbolBackend calls cannot be cancelled: their work may continue after the timeout, though it
 * can no longer touch the ledger or the result.
 */
export function createReviewerTools(env: ToolEnv): {
	tools: ToolSet;
	activeTools(ready: Readiness): string[];
	ledger: CallLedger;
	exhausted(): boolean;
} {
	const ledger = createCallLedger();
	const maxCalls = env.maxCalls ?? DEFAULT_MAX_CALLS;
	const timeoutMs = env.toolTimeoutMs ?? DEFAULT_TOOL_TIMEOUT_MS;
	let used = 0;
	let counter = 0;
	let refunds = 0;
	const idPrefix = randomBytes(4).toString("hex");

	const symbolEnv = (signal: AbortSignal) => ({
		ws: env.ws,
		backend: env.symbols,
		reader: env.blobs,
		signal,
		semanticLanguages: env.semanticLanguages,
	});

	const runners: Record<
		ToolName,
		(input: never, signal: AbortSignal, ctx: CallContext) => Promise<unknown>
	> = {
		read_file: (input, signal, ctx) =>
			readFile(
				{ blobs: tracingReader(env.blobs, ctx), ws: env.ws, signal },
				input,
			),
		search: (input, signal) => search({ ws: env.ws, signal }, input),
		symbols_overview: (input, signal) =>
			symbolsOverview(symbolEnv(signal), input),
		find_symbol: (input, signal) => findSymbol(symbolEnv(signal), input),
		find_references: (input, signal) =>
			findReferences(symbolEnv(signal), input),
	};

	function offered(name: ToolName, ready: Readiness): boolean {
		if (!hasCheckout(env.ws)) return name === "read_file" && ready.files;
		if (FILE_TOOLS.includes(name)) return ready.files;
		if (SEARCH_TOOLS.includes(name)) return ready.search_head;
		return ready.symbols_head;
	}

	function available(name: ToolName): boolean {
		const ready = env.ready?.();
		if (ready !== undefined) return offered(name, ready);
		return hasCheckout(env.ws) || name === "read_file";
	}

	async function guarded(
		name: ToolName,
		input: unknown,
		signal: AbortSignal,
		ctx: CallContext,
	): Promise<unknown> {
		const controller = new AbortController();
		const combined = AbortSignal.any([signal, controller.signal]);
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timedOut = new Promise<ToolError>((resolve) => {
			timer = setTimeout(() => {
				controller.abort();
				const onBase = (input as { ref?: unknown }).ref === "base";
				resolve(
					onBase
						? toolError(
								"warming_up",
								`${name} on the base side did not finish within ${timeoutMs}ms; the base checkout may still be building, retry shortly`,
							)
						: toolError("timeout", `${name} timed out after ${timeoutMs}ms`),
				);
			}, timeoutMs);
		});
		const run = Promise.resolve()
			.then(() => runners[name](input as never, combined, ctx))
			.catch((err: unknown) => {
				if (signal.aborted) throw err;
				return toolError("tool_failed", `${name} failed`, errorText(err));
			});
		let onAbort: (() => void) | undefined;
		const callerAborted = new Promise<never>((_, reject) => {
			onAbort = () => reject(signal.reason);
			if (signal.aborted) onAbort();
			else signal.addEventListener("abort", onAbort, { once: true });
		});
		try {
			return await Promise.race([run, timedOut, callerAborted]);
		} finally {
			clearTimeout(timer);
			if (onAbort) signal.removeEventListener("abort", onAbort);
		}
	}

	function reportToolError(tool: string, result: ToolError): void {
		try {
			void Promise.resolve(
				env.onToolError?.({
					tool,
					error: result.error,
					...(result.detail === undefined ? {} : { detail: result.detail }),
				}),
			).catch(() => undefined);
		} catch {
			return;
		}
	}

	async function execute(
		name: ToolName,
		input: unknown,
		toolCallId: string | undefined,
		abortSignal: AbortSignal | undefined,
	): Promise<string> {
		const id = toolCallId ?? `${idPrefix}-call-${++counter}`;
		const signals = [env.signal, abortSignal].filter(
			(s): s is AbortSignal => s !== undefined,
		);
		const ctx: CallContext = {};
		let result: unknown;
		if (!available(name)) {
			result = toolError("bad_args", "tool not available");
		} else if (used >= maxCalls) {
			result = toolError(
				"calls_exhausted",
				`the ${maxCalls} tool call budget is spent`,
			);
		} else {
			const callSignal = AbortSignal.any(signals);
			callSignal.throwIfAborted();
			used += 1;
			result = await guarded(name, input, callSignal, ctx);
			const onBase = (input as { ref?: unknown }).ref === "base";
			if (
				isToolError(result) &&
				(result.error === "warming_up" ||
					(onBase && result.error === "timeout")) &&
				refunds < MAX_WARMING_REFUNDS
			) {
				refunds += 1;
				used -= 1;
			}
		}
		ledger.record(
			id,
			name,
			input,
			returnedLocations(name, input, result, ctx.readPath),
		);
		if (isToolError(result)) reportToolError(name, result);
		const visible = isToolError(result)
			? { error: result.error, message: result.message }
			: result;
		return wrapUntrusted(JSON.stringify(visible), env.nonce?.());
	}

	const define = <S extends z.ZodType>(name: ToolName, schema: S) =>
		tool({
			description: SCHEMAS[name].description,
			inputSchema: schema,
			execute: (input: z.infer<S>, options) =>
				execute(name, input, options?.toolCallId, options?.abortSignal),
		});

	const tools: ToolSet = {
		read_file: define("read_file", SCHEMAS.read_file.schema),
		search: define("search", SCHEMAS.search.schema),
		symbols_overview: define(
			"symbols_overview",
			SCHEMAS.symbols_overview.schema,
		),
		find_symbol: define("find_symbol", SCHEMAS.find_symbol.schema),
		find_references: define("find_references", SCHEMAS.find_references.schema),
	};

	return {
		tools,
		ledger,
		exhausted: () => used >= maxCalls,
		activeTools(ready) {
			if (used >= maxCalls) return [];
			return (Object.keys(SCHEMAS) as ToolName[]).filter((name) =>
				offered(name, ready),
			);
		},
	};
}
