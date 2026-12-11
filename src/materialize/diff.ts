import { randomUUID } from "node:crypto";
import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { runGit } from "./git.js";

const MAX_EXCLUSIONS_FOR_PATCH = 1000;
const MAX_EXCLUDE_ARGV_BYTES = 100_000;
const MAX_EXCLUDE_PATH_BYTES = 4096;

/** One changed file; `status` is git's first status letter and `oldPath` is set for renames. */
export interface DiffFile {
	status: string;
	path: string;
	oldPath: string | null;
}

function malformed(): Error {
	return new Error("malformed name-status output");
}

/** Parses `git diff -z --name-status -M` output; throws on any malformed entry. */
export function parseNameStatus(raw: string): DiffFile[] {
	const fields = raw.split("\0");
	if (fields.pop() !== "") throw malformed();
	const files: DiffFile[] = [];
	let i = 0;
	while (i < fields.length) {
		const status = (fields[i] as string).charAt(0);
		if (status === "") throw malformed();
		const pathCount = status === "R" ? 2 : 1;
		const paths = fields.slice(i + 1, i + 1 + pathCount);
		if (paths.length < pathCount || paths.some((p) => p === "")) {
			throw malformed();
		}
		files.push(
			status === "R"
				? { status, oldPath: paths[0] as string, path: paths[1] as string }
				: { status, path: paths[0] as string, oldPath: null },
		);
		i += 1 + pathCount;
	}
	return files;
}

function assertExcludePath(index: number, path: string): void {
	const reason =
		path === ""
			? "empty path"
			: Buffer.byteLength(path) > MAX_EXCLUDE_PATH_BYTES
				? "path too long"
				: /[\0\n]/.test(path)
					? "path contains NUL or newline"
					: path === "." || path.startsWith("/")
						? "path must be relative to a subdirectory"
						: path
									.replace(/\/$/, "")
									.split("/")
									.some((seg) => seg === ".." || seg === "." || seg === "")
							? "path contains an empty, current or parent segment"
							: null;
	if (reason)
		throw new Error(`invalid excludePaths entry #${index}: ${reason}`);
}

function isExcluded(path: string, excluded: string[]): boolean {
	return excluded.some(
		(ex) => path === ex || path.startsWith(ex.endsWith("/") ? ex : `${ex}/`),
	);
}

function applyExclusions(file: DiffFile, excluded: string[]): DiffFile[] {
	const newGone = isExcluded(file.path, excluded);
	if (file.oldPath === null) return newGone ? [] : [file];
	const oldGone = isExcluded(file.oldPath, excluded);
	if (newGone && oldGone) return [];
	if (oldGone) return [{ status: "A", path: file.path, oldPath: null }];
	if (newGone) return [{ status: "D", path: file.oldPath, oldPath: null }];
	return [file];
}

/**
 * Computes the PR diff against the blobless cache (spec section 8). Returns
 * the changed files (renames carry `oldPath`) and the path of `pr.patch` in
 * `jobDir`, or a null `patchPath` when there are more than 1000 exclusions or
 * more than 100 000 bytes of exclude text (an argv-size guard). In that case the
 * list is filtered in JS after an unfiltered name-status, so rename pairing may
 * differ from git's: an excluded file takes part in rename detection and can
 * claim a rename candidate before it is filtered out.
 * Excluded paths are matched literally and appear in neither output. A rename
 * with only one side excluded appears as an add (old side excluded) or a
 * delete (new side excluded), in both the git and the JS-filter code paths.
 */
export async function computeDiff(
	ctx: CacheContext,
	a: {
		mergeBase: string;
		headSha: string;
		excludePaths: string[];
		jobDir: string;
	},
): Promise<{ files: DiffFile[]; patchPath: string | null }> {
	assertSha("mergeBase", a.mergeBase);
	assertSha("headSha", a.headSha);
	a.excludePaths.forEach((p, i) => {
		assertExcludePath(i, p);
	});
	const gitDir = ctx.layout.cacheDir(ctx.repoId);
	const skipPatch =
		a.excludePaths.length > MAX_EXCLUSIONS_FOR_PATCH ||
		a.excludePaths.reduce((n, p) => n + Buffer.byteLength(p), 0) >
			MAX_EXCLUDE_ARGV_BYTES;
	const pathspecs = [
		"--",
		".",
		...(skipPatch ? [] : a.excludePaths.map((p) => `:(exclude,literal)${p}`)),
	];
	const common = ["diff", "--no-ext-diff", "--no-textconv", "-M"];
	const revs = [a.mergeBase, a.headSha];

	const { stdout: names } = await runGit(
		[...common, "-z", "--name-status", ...revs, ...pathspecs],
		{ gitDir, env: ctx.env },
	);
	const parsed = parseNameStatus(names.toString("utf8"));
	const files = skipPatch
		? parsed.flatMap((f) => applyExclusions(f, a.excludePaths))
		: parsed;

	const patchPath = join(a.jobDir, "pr.patch");
	if (skipPatch) {
		await rm(patchPath, { force: true });
		return { files, patchPath: null };
	}
	const { stdout: patch } = await runGit([...common, ...revs, ...pathspecs], {
		gitDir,
		env: ctx.env,
	});
	await mkdir(a.jobDir, { recursive: true, mode: 0o700 });
	const tmpPath = `${patchPath}.${randomUUID()}.tmp`;
	try {
		await writeFile(tmpPath, patch, { flag: "wx", mode: 0o600 });
		await rename(tmpPath, patchPath);
	} catch (error) {
		await rm(tmpPath, { force: true });
		throw error;
	}
	return { files, patchPath };
}
