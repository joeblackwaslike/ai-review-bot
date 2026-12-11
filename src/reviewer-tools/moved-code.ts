import { createHash } from "node:crypto";
import { TRUNCATED_MARK } from "./git-runner.js";
import { describePortError } from "./github-port.js";
import { normalizeRepoPath } from "./paths.js";
import type { GitRunner } from "./tool-set.js";
import type { ToolError } from "./types.js";

const MAX_ENTRIES = 20;
const MAX_BLAME_LINES = 200;
const SAFE_FLAGS = ["--no-ext-diff", "--no-textconv"];
const ESC = String.fromCharCode(27);
const SGR = new RegExp(`${ESC}\\[[0-9;]*m`, "g");
const LEADING_SGR = new RegExp(`^${ESC}\\[([0-9;]*)m`);
const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/;
const BLAME_HEADER = /^[0-9a-f]{40,64} \d+ \d+(?: \d+)?$/;

const OLD_MOVED_COLORS = {
	oldMoved: ["blue", "34"],
	oldMovedAlternative: ["yellow", "33"],
	oldMovedDimmed: ["brightblue", "94"],
	oldMovedAlternativeDimmed: ["brightyellow", "93"],
} as const;
const NEW_MOVED_COLORS = {
	newMoved: ["magenta", "35"],
	newMovedAlternative: ["white", "37"],
	newMovedDimmed: ["brightmagenta", "95"],
	newMovedAlternativeDimmed: ["brightwhite", "97"],
} as const;
const PLAIN_COLORS: Record<string, string> = {
	old: "red",
	new: "green",
	context: "normal",
	plain: "normal",
	meta: "bold",
	frag: "cyan",
	func: "normal",
	commit: "normal",
	whitespace: "normal",
};

const colorConfig = (): string[] =>
	[
		...Object.entries(OLD_MOVED_COLORS).map(([k, [name]]) => [k, name]),
		...Object.entries(NEW_MOVED_COLORS).map(([k, [name]]) => [k, name]),
		...Object.entries(PLAIN_COLORS),
	].flatMap(([key, value]) => ["-c", `color.diff.${key}=${value}`]);

const OLD_CODES: ReadonlySet<string> = new Set(
	Object.values(OLD_MOVED_COLORS).map(([, code]) => code),
);
const NEW_CODES: ReadonlySet<string> = new Set(
	Object.values(NEW_MOVED_COLORS).map(([, code]) => code),
);

export interface Range {
	path: string;
	start: number;
	end: number;
}

export interface MovedCodeInput {
	path?: string;
	origin?: Range;
}

export interface MovedCodeResult {
	files: { status: "R" | "C"; old: string; new: string; similarity: number }[];
	blocks: { from?: Range; to?: Range; lines: number }[];
	origins?: { path: string; sha: string; lines: number }[];
	origins_unavailable?: true;
	truncated: boolean;
	omitted: number;
	notes: string[];
	items: { path: string; line: number; end: number }[];
}

const BLAME_REASON_CHARS = 120;

function explainBlameFailure(err: unknown): string {
	const stderr = (err as { stderr?: unknown } | null)?.stderr;
	const message = err instanceof Error ? err.message : "";
	const newline = message.indexOf("\n");
	const raw =
		typeof stderr === "string" && stderr.trim() !== ""
			? stderr
			: newline !== -1
				? message.slice(newline + 1)
				: "";
	const line =
		raw
			.trim()
			.split("\n")[0]
			?.replace(/^fatal:\s*/, "") ?? "";
	return line === "" ? "git blame failed" : line.slice(0, BLAME_REASON_CHARS);
}

const blameFailedNote = (reason: string): string =>
	`git blame failed for the requested origin range (${reason}), so origins are unavailable; the rename and move data above is unaffected.`;

const NOTES = [
	"A body that changed in transit shows as unmoved lines at the changed spots; only its unchanged runs are reported as moved.",
	"Git marks a moved run only when it holds 20 or more alphanumeric characters, so smaller moved blocks are not reported.",
	"A renamed symbol is invisible unless its body lines survive unchanged. Use read_file on a pair of ranges to check whether a moved body is byte-identical.",
];

const badArgs = (message: string): ToolError => ({
	error: "bad_args",
	message,
});

interface Cut {
	text: string;
	truncated: boolean;
}

function cut(output: string): Cut {
	return output.endsWith(TRUNCATED_MARK)
		? { text: output.slice(0, -TRUNCATED_MARK.length), truncated: true }
		: { text: output, truncated: false };
}

function parseNameStatus(
	raw: string,
	truncated: boolean,
): MovedCodeResult["files"] {
	const tokens = raw.split("\0");
	const files: MovedCodeResult["files"] = [];
	for (let i = 0; i < tokens.length; i++) {
		const status = tokens[i] ?? "";
		const kind = status[0];
		if (kind === "R" || kind === "C") {
			const old = tokens[i + 1];
			const next = tokens[i + 2];
			if (old === undefined || next === undefined || next === "") break;
			files.push({
				status: kind,
				old,
				new: next,
				similarity: Number.parseInt(status.slice(1), 10) || 0,
			});
			i += 2;
		} else if (status !== "") {
			i += 1;
		}
	}
	return truncated ? files.slice(0, -1) : files;
}

interface Piece {
	side: "old" | "new";
	path: string;
	start: number;
	end: number;
	code: string;
	lines: string[];
}

function diffPath(field: string, prefix: string): string | undefined {
	const path = field.replace(/\t$/, "");
	if (!path.startsWith(prefix)) return undefined;
	return path.slice(prefix.length);
}

function parseMovedPieces(output: string): Piece[] {
	const pieces: Piece[] = [];
	let oldPath: string | undefined;
	let newPath: string | undefined;
	let oldLine = 0;
	let newLine = 0;
	let inHunk = false;
	let last: { old?: Piece; new?: Piece } = {};

	const place = (
		side: "old" | "new",
		path: string | undefined,
		line: number,
		code: string,
		body: string,
	): void => {
		if (path === undefined) return;
		const open = last[side];
		if (
			open !== undefined &&
			open.path === path &&
			open.code === code &&
			open.end === line - 1
		) {
			open.end = line;
			open.lines.push(body);
			return;
		}
		const piece: Piece = {
			side,
			path,
			start: line,
			end: line,
			code,
			lines: [body],
		};
		pieces.push(piece);
		last[side] = piece;
	};

	for (const raw of output.split("\n")) {
		const code = LEADING_SGR.exec(raw)?.[1] ?? "";
		const line = raw.replaceAll(SGR, "");
		if (line.startsWith("diff --git ")) {
			oldPath = undefined;
			newPath = undefined;
			inHunk = false;
			last = {};
			continue;
		}
		const hunk = HUNK.exec(line);
		if (hunk) {
			oldLine = Number(hunk[1]);
			newLine = Number(hunk[2]);
			inHunk = true;
			last = {};
			continue;
		}
		if (!inHunk) {
			if (line.startsWith("--- ")) oldPath = diffPath(line.slice(4), "a/");
			else if (line.startsWith("+++ ")) newPath = diffPath(line.slice(4), "b/");
			continue;
		}
		const sign = line[0];
		if (sign === "-") {
			const n = oldLine++;
			if (OLD_CODES.has(code)) place("old", oldPath, n, code, line.slice(1));
		} else if (sign === "+") {
			const n = newLine++;
			if (NEW_CODES.has(code)) place("new", newPath, n, code, line.slice(1));
		} else if (sign === " ") {
			oldLine++;
			newLine++;
		}
	}
	return pieces;
}

const normalizedHash = (piece: Piece): string =>
	createHash("sha256")
		.update(piece.lines.map((l) => l.replaceAll(/\s+/g, "")).join("\n"))
		.digest("hex");

const rangeOf = (piece: Piece): Range => ({
	path: piece.path,
	start: piece.start,
	end: piece.end,
});

function pairBlocks(pieces: Piece[]): MovedCodeResult["blocks"] {
	const added = new Map<string, Piece[]>();
	for (const piece of pieces) {
		if (piece.side !== "new") continue;
		const key = normalizedHash(piece);
		added.set(key, [...(added.get(key) ?? []), piece]);
	}
	const blocks: MovedCodeResult["blocks"] = [];
	for (const piece of pieces) {
		if (piece.side !== "old") continue;
		const match = added.get(normalizedHash(piece))?.shift();
		blocks.push({
			from: rangeOf(piece),
			...(match ? { to: rangeOf(match) } : {}),
			lines: piece.lines.length,
		});
	}
	for (const queue of added.values()) {
		for (const piece of queue) {
			blocks.push({ to: rangeOf(piece), lines: piece.lines.length });
		}
	}
	return blocks.sort((a, b) => b.lines - a.lines);
}

function parseBlame(raw: string): NonNullable<MovedCodeResult["origins"]> {
	const counts = new Map<
		string,
		{ path: string; sha: string; lines: number }
	>();
	let sha = "";
	for (const line of raw.split("\n")) {
		if (BLAME_HEADER.test(line)) {
			sha = line.slice(0, line.indexOf(" "));
		} else if (line.startsWith("filename ") && sha !== "") {
			const path = line.slice("filename ".length);
			const key = `${sha}\0${path}`;
			const entry = counts.get(key) ?? { path, sha, lines: 0 };
			entry.lines += 1;
			counts.set(key, entry);
		}
	}
	return [...counts.values()].sort((a, b) => b.lines - a.lines);
}

function checkOrigin(
	origin: Range,
	changedPaths: ReadonlySet<string>,
): Range | ToolError {
	const normalized = normalizeRepoPath(origin.path);
	if ("error" in normalized) return normalized;
	if (!changedPaths.has(normalized.path)) {
		return badArgs("origin.path is not a file this PR changed");
	}
	const { start, end } = origin;
	if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1) {
		return badArgs("origin start and end must be positive integers");
	}
	if (end < start) return badArgs("origin end is before start");
	if (end - start + 1 > MAX_BLAME_LINES) {
		return badArgs(`origin range is longer than ${MAX_BLAME_LINES} lines`);
	}
	return { path: normalized.path, start, end };
}

const capped = <T>(list: T[]): { kept: T[]; omitted: number } => ({
	kept: list.slice(0, MAX_ENTRIES),
	omitted: Math.max(0, list.length - MAX_ENTRIES),
});

/**
 * Which files the PR renamed or copied, which blocks it moved, and optionally where a range of
 * added lines came from. Runs three argv-only git calls with external diff and textconv drivers
 * disabled; the color-moved diff is parsed by sentinel SGR colors that differ from git's defaults.
 */
export async function runMovedCode(
	git: GitRunner,
	input: MovedCodeInput,
	changedPaths: ReadonlySet<string>,
	signal?: AbortSignal,
	timeoutMs?: number,
	report?: (detail: string) => void,
): Promise<MovedCodeResult | ToolError> {
	signal?.throwIfAborted();
	let filter: string | undefined;
	if (input.path !== undefined) {
		const normalized = normalizeRepoPath(input.path);
		if ("error" in normalized) return normalized;
		if (!changedPaths.has(normalized.path)) {
			return badArgs("path is not a file this PR changed");
		}
		filter = normalized.path;
	}
	let origin: Range | undefined;
	if (input.origin) {
		const checked = checkOrigin(input.origin, changedPaths);
		if ("error" in checked) return checked;
		origin = checked;
	}

	const range = `${git.baseSha}...${git.headSha}`;
	const quiet = ["-c", "core.quotePath=false"];
	const callOptions = {
		...(signal ? { signal } : {}),
		...(timeoutMs === undefined ? {} : { timeoutMs }),
	};
	const [names, moved, blame] = await Promise.all([
		git
			.run(
				[
					...quiet,
					"diff",
					"-M",
					"-C",
					"--find-copies-harder",
					"--name-status",
					"-z",
					...SAFE_FLAGS,
					range,
				],
				callOptions,
			)
			.then(cut),
		git
			.run(
				[
					...quiet,
					...colorConfig(),
					"diff",
					"--color=always",
					"--color-moved=zebra",
					"--color-moved-ws=allow-indentation-change",
					"--src-prefix=a/",
					"--dst-prefix=b/",
					...SAFE_FLAGS,
					range,
				],
				callOptions,
			)
			.then(cut),
		origin
			? git
					.run(
						[
							...quiet,
							"blame",
							"--line-porcelain",
							"-w",
							"-M",
							"-C",
							"-C",
							"-C",
							...SAFE_FLAGS,
							"-L",
							`${origin.start},${origin.end}`,
							git.headSha,
							"--",
							origin.path,
						],
						callOptions,
					)
					.then(cut)
					.catch((error: unknown) => {
						if (signal?.aborted) throw error;
						const detail = describePortError(error);
						report?.(detail);
						return { failed: explainBlameFailure(error) };
					})
			: undefined,
	]);

	const touches = (r?: Range): boolean => r?.path === filter;
	const files = parseNameStatus(names.text, names.truncated).filter(
		(f) => filter === undefined || f.old === filter || f.new === filter,
	);
	const blocks = pairBlocks(parseMovedPieces(moved.text)).filter(
		(b) => filter === undefined || touches(b.from) || touches(b.to),
	);
	const keptFiles = capped(files);
	const keptBlocks = capped(blocks);
	let omitted = keptFiles.omitted + keptBlocks.omitted;
	let truncated = names.truncated || moved.truncated || omitted > 0;

	signal?.throwIfAborted();
	let origins: MovedCodeResult["origins"];
	let blameFailed = false;
	let blameReason = "";
	if (blame && "failed" in blame) {
		blameFailed = true;
		blameReason = blame.failed;
	} else if (blame) {
		const kept = capped(parseBlame(blame.text));
		origins = kept.kept;
		omitted += kept.omitted;
		truncated = truncated || blame.truncated || kept.omitted > 0;
	}

	const items = keptBlocks.kept.flatMap((b) =>
		[b.from, b.to].flatMap((r) =>
			r ? [{ path: r.path, line: r.start, end: r.end }] : [],
		),
	);
	return {
		files: keptFiles.kept,
		blocks: keptBlocks.kept,
		...(origins ? { origins } : {}),
		...(blameFailed ? { origins_unavailable: true as const } : {}),
		truncated,
		omitted,
		notes: blameFailed ? [...NOTES, blameFailedNote(blameReason)] : NOTES,
		items,
	};
}
