import { paginateWindow } from "./paging.js";
import { normalizeRepoPath } from "./paths.js";
import { containsSecret, isSensitivePath } from "./sensitive-paths.js";
import type {
	BlobReader,
	BlobResult,
	Page,
	Ref,
	ToolError,
	Workspace,
} from "./types.js";

const DEFAULT_LIMIT = 120;
const MAX_LIMIT = 500;
const DEFAULT_WINDOW = 60;
const MAX_LINE_CHARS = 500;
const MAX_PAGE_BYTES = 64 * 1024;

/** Arguments of read_file: a range by offset and limit, or by around_line and window; if both are sent, around_line wins and the ignored fields are noted. */
export interface ReadFileInput {
	path: string;
	ref: Ref;
	offset?: number;
	limit?: number;
	around_line?: number;
	window?: number;
}

/** One page of numbered lines plus the file size in bytes, or a ToolError. */
export type ReadFileResult =
	| (Page<{ n: number; text: string }> & { bytes: number })
	| ToolError;

const excludedError = (): ToolError => ({
	error: "excluded",
	message: "path is excluded from this review",
});

const badArgs = (message: string): ToolError => ({
	error: "bad_args",
	message,
});

const isInt = (v: number | undefined, min: number): boolean =>
	v === undefined || (Number.isInteger(v) && v >= min);

function countLines(text: string): number {
	let count = 0;
	let at = text.indexOf("\n");
	while (at !== -1) {
		count++;
		at = text.indexOf("\n", at + 1);
	}
	return text !== "" && !text.endsWith("\n") ? count + 1 : count;
}

function readLines(
	text: string,
	start: number,
	end: number,
	cut: Set<number>,
): { n: number; text: string }[] {
	const out: { n: number; text: string }[] = [];
	let pos = 0;
	for (let i = 0; i < end; i++) {
		const nl = text.indexOf("\n", pos);
		const stop = nl === -1 ? text.length : nl;
		if (i >= start) {
			const raw = text.slice(pos, stop);
			const clean = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
			if (clean.length > MAX_LINE_CHARS) cut.add(i + 1);
			out.push({ n: i + 1, text: clean.slice(0, MAX_LINE_CHARS) });
		}
		if (nl === -1) break;
		pos = nl + 1;
	}
	return out;
}

function fileError(blob: Exclude<BlobResult, { kind: "text" }>): ToolError {
	switch (blob.kind) {
		case "missing": {
			return { error: "not_found", message: "no such file at this ref" };
		}
		case "directory": {
			return { error: "directory", message: "path is a directory" };
		}
		case "submodule": {
			return { error: "submodule", message: "path is a submodule" };
		}
		case "binary": {
			return { error: "binary", message: "binary file has no text content" };
		}
		case "lfs_pointer": {
			return { error: "lfs_pointer", message: "file is a Git LFS pointer" };
		}
		case "too_large": {
			return {
				error: "too_large",
				message: `file is ${blob.bytes} bytes, over the read cap; use search instead`,
			};
		}
	}
}

function capPageBytes<T extends { text: string }>(page: Page<T>): Page<T> {
	let used = 0;
	let keep = 0;
	for (const item of page.items) {
		used += Buffer.byteLength(item.text);
		if (used > MAX_PAGE_BYTES && keep > 0) break;
		keep++;
	}
	if (keep === page.items.length) return page;
	const end = page.offset + keep;
	return {
		...page,
		items: page.items.slice(0, keep),
		returned: keep,
		next_offset: end < page.total ? end : null,
		notes: [
			...page.notes,
			"page cut at 64 KiB of text; continue at next_offset",
		],
	};
}

/** Read one page of a file from the git object store on either side of the PR. Returns a ToolError instead of throwing, except that it rethrows when the caller's AbortSignal fires. */
export async function readFile(
	env: {
		blobs: BlobReader;
		ws: Pick<Workspace, "excluded" | "renamedFrom">;
		signal?: AbortSignal;
	},
	input: ReadFileInput,
): Promise<ReadFileResult> {
	if (typeof input.path !== "string") {
		return { error: "bad_path", message: "path must be a string" };
	}
	if (input.ref !== "base" && input.ref !== "head") {
		return badArgs('ref must be "base" or "head"');
	}
	const ignoredPaging = [
		input.offset !== undefined ? "offset" : undefined,
		input.limit !== undefined ? "limit" : undefined,
	].filter((name) => name !== undefined);
	const pagingWins = input.around_line === undefined;
	if (
		(pagingWins && (!isInt(input.offset, 0) || !isInt(input.limit, 1))) ||
		!isInt(input.around_line, 1) ||
		!isInt(input.window, 0)
	) {
		return badArgs(
			"offset, limit, around_line and window must be valid integers",
		);
	}
	if (input.window !== undefined && input.around_line === undefined) {
		return badArgs("window needs around_line");
	}

	const normalized = normalizeRepoPath(input.path);
	if (!("ok" in normalized)) return normalized;
	const path = normalized.path;
	if (env.ws.excluded(path) || isSensitivePath(path)) return excludedError();

	let blob: BlobResult;
	let renamedFrom: string | undefined;
	try {
		blob = await env.blobs.read(input.ref, path, env.signal);
		if (blob.kind === "missing" && input.ref === "base") {
			const old = env.ws.renamedFrom(path);
			if (old !== undefined) {
				if (env.ws.excluded(old) || isSensitivePath(old)) {
					return excludedError();
				}
				const oldBlob = await env.blobs.read("base", old, env.signal);
				if (oldBlob.kind === "text") {
					blob = oldBlob;
					renamedFrom = old;
				} else if (oldBlob.kind === "too_large") {
					blob = oldBlob;
				}
			}
		}
	} catch (error) {
		if (env.signal?.aborted) throw error;
		if ((error as { killed?: unknown } | null)?.killed === true) {
			return { error: "timeout", message: "reading the file timed out" };
		}
		return {
			error: "tool_failed",
			message: "reading the file failed",
			detail: error instanceof Error ? error.message : String(error),
		};
	}
	if (blob.kind !== "text") return fileError(blob);
	if (containsSecret(blob.text)) return excludedError();

	const cut = new Set<number>();
	let offset = input.offset;
	let limit = input.limit;
	const notes: string[] =
		renamedFrom === undefined
			? []
			: [`read base path ${renamedFrom} (renamed from)`];
	if (input.around_line !== undefined) {
		if (ignoredPaging.length > 0) {
			notes.push(
				`${ignoredPaging.join(" and ")} ignored because around_line was given; to page, drop around_line and window and send offset and limit`,
			);
		}
		const maxWindow = Math.floor((MAX_LIMIT - 1) / 2);
		const requested = input.window ?? DEFAULT_WINDOW;
		const window = Math.min(requested, maxWindow);
		if (window !== requested) notes.push(`window clamped to ${maxWindow}`);
		offset = Math.max(0, input.around_line - 1 - window);
		limit = input.around_line - 1 + window - offset + 1;
	}
	const text = blob.text;
	const page = paginateWindow(
		countLines(text),
		(start, end) => readLines(text, start, end, cut),
		{
			offset,
			limit,
			defaultLimit: DEFAULT_LIMIT,
			maxLimit: MAX_LIMIT,
			notes,
		},
	);
	const capped = capPageBytes(page);
	const cutCount = capped.items.filter((item) => cut.has(item.n)).length;
	if (cutCount > 0) {
		capped.notes = [
			...capped.notes,
			`${cutCount} ${cutCount === 1 ? "line" : "lines"} cut at ${MAX_LINE_CHARS} characters`,
		];
	}
	return { ...capped, bytes: blob.bytes };
}
