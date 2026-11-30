import type { ToolError } from "./types.js";

const badPath = (message: string): ToolError => ({
	error: "bad_path",
	message,
});

/** Normalize a repo-relative path, rejecting anything that could escape the repo or touch .git. */
export function normalizeRepoPath(
	path: string,
): { ok: true; path: string } | ToolError {
	if (path.startsWith("/")) return badPath("absolute paths are not allowed");
	if (path.includes("\\")) return badPath("backslashes are not allowed");
	if (path.includes("\0")) return badPath("NUL is not allowed");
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
	return { ok: true, glob };
}

/** Escape glob metacharacters so a literal repo path matches only itself as a ripgrep glob. */
export function escapeGlobPath(path: string): string {
	return path.replace(/[\\*?[\]{}]/g, "\\$&").replace(/^[!#]/, "\\$&");
}
