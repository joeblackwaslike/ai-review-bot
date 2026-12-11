import type { ToolError } from "./types.js";

const MAX_GLOB_CHARS = 256;
const MAX_GLOB_WILDCARDS = 16;
const MAX_BRACE_DEPTH = 4;
const MAX_BRACE_GROUPS = 8;

const withoutEscapes = (glob: string): string =>
	glob.replaceAll(/\\[\s\S]/g, "");

function braceShape(glob: string): { depth: number; groups: number } {
	let current = 0;
	let depth = 0;
	let groups = 0;
	for (const c of withoutEscapes(glob)) {
		if (c === "{") {
			groups++;
			depth = Math.max(depth, ++current);
		} else if (c === "}" && current > 0) {
			current--;
		}
	}
	return { depth, groups };
}

const badPath = (message: string): ToolError => ({
	error: "bad_path",
	message,
});

export function hasControlCharacter(path: string): boolean {
	for (let i = 0; i < path.length; i++) {
		const code = path.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
}

/** Normalize a repo-relative path, rejecting anything that could escape the repo or touch .git. */
export function normalizeRepoPath(
	path: string,
): { ok: true; path: string } | ToolError {
	if (path.startsWith("/")) return badPath("absolute paths are not allowed");
	if (path.includes("\\")) return badPath("backslashes are not allowed");
	if (path.includes("\0")) return badPath("NUL is not allowed");
	if (hasControlCharacter(path)) {
		return badPath("control characters are not allowed");
	}
	const segments: string[] = [];
	for (const segment of path.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") return badPath("'..' segments are not allowed");
		if (segment.toLowerCase() === ".git") {
			return badPath(".git paths are not allowed");
		}
		segments.push(segment);
	}
	if (segments.length === 0) return badPath("empty path");
	return { ok: true, path: segments.join("/") };
}

/** Validate an optional search glob; negated globs are rejected. */
export function safeGlob(
	glob: string | undefined,
): { ok: true; glob?: string } | ToolError {
	if (glob === undefined) return { ok: true };
	if (glob.startsWith("!")) {
		return { error: "bad_args", message: "negated globs are not allowed" };
	}
	if (hasControlCharacter(glob)) {
		return { error: "bad_args", message: "control characters are not allowed" };
	}
	if (glob.length > MAX_GLOB_CHARS) {
		return {
			error: "bad_args",
			message: `glob is longer than ${MAX_GLOB_CHARS} characters`,
		};
	}
	if (
		withoutEscapes(glob).replaceAll(/[^*?]/g, "").length > MAX_GLOB_WILDCARDS
	) {
		return {
			error: "bad_args",
			message: `glob has more than ${MAX_GLOB_WILDCARDS} wildcards`,
		};
	}
	const braces = braceShape(glob);
	if (braces.depth > MAX_BRACE_DEPTH || braces.groups > MAX_BRACE_GROUPS) {
		return { error: "bad_args", message: "glob has too many brace groups" };
	}
	return { ok: true, glob };
}

/** Escape glob metacharacters so a literal repo path matches only itself as a ripgrep glob; a slashless path is anchored with a leading slash because ripgrep matches it at any depth otherwise. */
export function escapeGlobPath(path: string): string {
	const escaped = path
		.replaceAll(/[\\*?[\]{}]/g, String.raw`\$&`)
		.replace(/^[!#]/, String.raw`\$&`);
	return escaped.includes("/") ? escaped : `/${escaped}`;
}
