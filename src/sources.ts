import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile as fsReadFile } from "node:fs/promises";
import path from "node:path";

export interface AuditFile {
	path: string;
	content: string;
}
export type FileMode = "changed" | "full";
export type GitRunner = (args: readonly string[]) => string;

export const CODE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".py",
	".go",
	".rs",
	".rb",
	".java",
	".cs",
	".cpp",
	".c",
	".h",
	".swift",
	".kt",
]);

export function hasCodeExtension(p: string): boolean {
	const dot = p.lastIndexOf(".");
	return dot !== -1 && CODE_EXTENSIONS.has(p.slice(dot));
}

export function defaultGitRunner(cwd: string): GitRunner {
	return (args) =>
		execFileSync("git", [...args], {
			cwd,
			encoding: "utf-8",
			maxBuffer: 64 * 1024 * 1024,
		});
}

function defaultBranch(runGit: GitRunner): string {
	// Resolve origin/HEAD → remote-tracking ref "origin/<name>"; this lets
	// merge-base work without a local branch of the same name. Fall back to the
	// bare "main" only when origin/HEAD is unset.
	try {
		const ref = runGit([
			"symbolic-ref",
			"--quiet",
			"refs/remotes/origin/HEAD",
		]).trim();
		const name = ref.split("/").pop();
		if (name) return `origin/${name}`;
	} catch {
		// origin/HEAD not set; fall through
	}
	return "main";
}

function changedPaths(runGit: GitRunner): string[] {
	const base = defaultBranch(runGit);
	const mergeBase = runGit(["merge-base", "HEAD", base]).trim() || base;
	const committed = runGit(["diff", "--name-only", mergeBase])
		.split("\n")
		.map((l) => l.trim())
		.filter(Boolean);
	// porcelain lines look like " M path", "?? path", "A  path",
	// or rename entries "R  old -> new" — take the new path after " -> "
	const working = runGit(["status", "--porcelain"])
		.split("\n")
		.map((l) => {
			const rest = l.slice(3).trim();
			const arrow = rest.indexOf(" -> ");
			return arrow === -1 ? rest : rest.slice(arrow + 4).trim();
		})
		.filter(Boolean);
	return [...committed, ...working];
}

export async function collectFilesFromLocal(opts: {
	cwd: string;
	mode: FileMode;
	runGit?: GitRunner;
	readFile?: (p: string) => Promise<string>;
}): Promise<AuditFile[]> {
	const runGit = opts.runGit ?? defaultGitRunner(opts.cwd);
	const readFile =
		opts.readFile ??
		((p: string) => fsReadFile(path.join(opts.cwd, p), "utf-8"));

	const raw =
		opts.mode === "full"
			? runGit(["ls-files"])
					.split("\n")
					.map((l) => l.trim())
			: changedPaths(runGit);

	const unique = [...new Set(raw.filter(Boolean))]
		.filter(hasCodeExtension)
		.sort();

	const root = path.resolve(opts.cwd);
	const files: AuditFile[] = [];
	for (const p of unique) {
		// Guard against path traversal: skip anything that resolves outside cwd.
		const abs = path.resolve(opts.cwd, p);
		if (abs !== root && !abs.startsWith(root + path.sep)) continue;
		try {
			files.push({ path: p, content: await readFile(p) });
		} catch {
			// deleted, unreadable, or binary — skip
		}
	}
	return files;
}

/**
 * Collect the code files touched by a single commit, reading each file's
 * content **as of that commit** (`git show <sha>:<path>`) rather than the
 * current working tree — the review must reflect the commit, not later edits.
 *
 * Renamed and deleted paths are handled implicitly: `diff-tree` lists the old
 * path too, but `git show <sha>:<oldpath>` fails for a path that no longer
 * exists at the commit, so it is skipped. Reads from the object DB (not the
 * filesystem), so no path-traversal guard is required.
 */
export async function collectFilesFromCommit(opts: {
	cwd: string;
	sha: string;
	runGit?: GitRunner;
}): Promise<AuditFile[]> {
	const runGit = opts.runGit ?? defaultGitRunner(opts.cwd);

	const raw = runGit([
		"diff-tree",
		"--no-commit-id",
		"--name-only",
		"-r",
		opts.sha,
	])
		.split("\n")
		.map((l) => l.trim());

	const unique = [...new Set(raw.filter(Boolean))]
		.filter(hasCodeExtension)
		.sort();

	const files: AuditFile[] = [];
	for (const p of unique) {
		try {
			files.push({ path: p, content: runGit(["show", `${opts.sha}:${p}`]) });
		} catch {
			// deleted in this commit (or the old side of a rename) — skip
		}
	}
	return files;
}

export type RangeChange = {
	path: string;
	oldPath: string | null;
	status: "A" | "M" | "D" | "R";
};

function refExists(runGit: GitRunner, ref: string): boolean {
	try {
		runGit(["rev-parse", "--verify", "--quiet", ref]);
		return true;
	} catch {
		return false;
	}
}

/** Explicit ref, else origin/HEAD's target, else origin/main, else origin/master. */
export function resolveBase(runGit: GitRunner, explicit?: string): string {
	if (explicit) return explicit;
	try {
		const head = runGit([
			"symbolic-ref",
			"--quiet",
			"refs/remotes/origin/HEAD",
		]).trim();
		const ref = head.replace(/^refs\/remotes\//, "");
		if (ref && refExists(runGit, ref)) return ref;
	} catch {
		// no origin/HEAD; fall through
	}
	for (const ref of ["origin/main", "origin/master"]) {
		if (refExists(runGit, ref)) return ref;
	}
	throw new Error("No base branch found");
}

export type NameStatus = { code: string; path: string; oldPath: string | null };

/** `git diff -M --name-status -z <from> HEAD`, parsed from NUL-separated fields so no path is ever quoted. */
export function nameStatusSince(runGit: GitRunner, from: string): NameStatus[] {
	const fields = runGit([
		"diff",
		"-M",
		"--name-status",
		"-z",
		from,
		"HEAD",
	]).split("\0");
	const records: NameStatus[] = [];
	for (let i = 0; i < fields.length; ) {
		const code = fields[i++] ?? "";
		if (!code) continue;
		const first = fields[i++] ?? "";
		const paired = code.startsWith("R") || code.startsWith("C");
		const second = paired ? (fields[i++] ?? "") : "";
		if (!first || (paired && !second)) continue;
		records.push(
			paired
				? { code, path: second, oldPath: first }
				: { code, path: first, oldPath: null },
		);
	}
	return records;
}

/** Code-file changes between merge-base(base, HEAD) and HEAD. Unexpected statuses count as modified. */
export function listRangeChanges(
	runGit: GitRunner,
	base: string,
): { mergeBase: string; changes: RangeChange[] } {
	const mergeBase = runGit(["merge-base", "HEAD", base]).trim();
	const changes: RangeChange[] = [];
	for (const { code, path: p, oldPath } of nameStatusSince(runGit, mergeBase)) {
		if (!hasCodeExtension(p)) continue;
		const kind = code[0];
		if (kind === "R" && oldPath !== null) {
			changes.push({ path: p, oldPath, status: "R" });
		} else {
			const status = kind === "A" ? "A" : kind === "D" ? "D" : "M";
			changes.push({ path: p, oldPath: null, status });
		}
	}
	return { mergeBase, changes };
}

const PATH_HEADERS = [
	"diff --git ",
	"index ",
	"--- ",
	"+++ ",
	"rename from ",
	"rename to ",
	"copy from ",
	"copy to ",
	"similarity index ",
	"dissimilarity index ",
];

/** Drops the path-bearing header lines before each file's first hunk, so a pure rename hashes like the unrenamed diff. */
function withoutPathHeaders(diff: string): string {
	let inHeader = false;
	return diff
		.split("\n")
		.filter((line) => {
			if (line.startsWith("diff --git ")) inHeader = true;
			else if (line.startsWith("@@")) inHeader = false;
			return !(inHeader && PATH_HEADERS.some((h) => line.startsWith(h)));
		})
		.join("\n");
}

/** sha1 of the file's diff from the merge base to HEAD, ignoring path headers. Pass `oldPath` for a rename so the diff pairs both sides. */
export function diffHash(
	runGit: GitRunner,
	mergeBase: string,
	filePath: string,
	oldPath?: string | null,
): string {
	const diff = oldPath
		? runGit(["diff", "-M", mergeBase, "HEAD", "--", oldPath, filePath])
		: runGit(["diff", mergeBase, "HEAD", "--", filePath]);
	return createHash("sha1").update(withoutPathHeaders(diff)).digest("hex");
}

/** Reads non-deleted changed files at HEAD from the object DB. A path absent at HEAD is skipped; any other read failure is rethrown. */
export async function collectFilesFromRange(opts: {
	cwd: string;
	changes: RangeChange[];
	only?: ReadonlySet<string> | undefined;
	runGit?: GitRunner | undefined;
}): Promise<AuditFile[]> {
	const runGit = opts.runGit ?? defaultGitRunner(opts.cwd);
	const files: AuditFile[] = [];
	for (const c of opts.changes) {
		if (c.status === "D" || (opts.only && !opts.only.has(c.path))) continue;
		try {
			files.push({ path: c.path, content: runGit(["show", `HEAD:${c.path}`]) });
		} catch (error) {
			if (runGit(["ls-tree", "-z", "HEAD", "--", c.path]) !== "") throw error;
		}
	}
	return files;
}
