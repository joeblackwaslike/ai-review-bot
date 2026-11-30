import { mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { runGit } from "./git.js";

const MAX_EXCLUSIONS_FOR_PATCH = 1000;

/** One changed file; `status` is git's first status letter and `oldPath` is set for renames. */
export interface DiffFile {
	status: string;
	path: string;
	oldPath: string | null;
}

function parseNameStatus(raw: string): DiffFile[] {
	const fields = raw.split("\0");
	const files: DiffFile[] = [];
	let i = 0;
	while (i < fields.length && fields[i] !== "") {
		const status = (fields[i] as string).charAt(0);
		if (status === "R" || status === "C") {
			files.push({
				status,
				oldPath: fields[i + 1] as string,
				path: fields[i + 2] as string,
			});
			i += 3;
		} else {
			files.push({ status, path: fields[i + 1] as string, oldPath: null });
			i += 2;
		}
	}
	return files;
}

/**
 * Computes the PR diff against the blobless cache (spec section 8). Returns
 * the changed files (renames carry `oldPath`) and the path of `pr.patch` in
 * `jobDir`, or a null `patchPath` when there are more than 1000 exclusions.
 * Excluded paths are matched literally and appear in neither output.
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
	if (a.excludePaths.some((p) => p === "")) {
		throw new Error("invalid excludePaths: empty path");
	}
	const gitDir = ctx.layout.cacheDir(ctx.repoId);
	const pathspecs = [
		"--",
		".",
		...a.excludePaths.map((p) => `:(exclude,literal)${p}`),
	];
	const common = ["diff", "--no-ext-diff", "--no-textconv", "-M"];
	const revs = [a.mergeBase, a.headSha];

	const { stdout: names } = await runGit(
		[...common, "-z", "--name-status", ...revs, ...pathspecs],
		{ gitDir, env: ctx.env },
	);
	const files = parseNameStatus(names.toString("utf8"));

	const patchPath = join(a.jobDir, "pr.patch");
	if (a.excludePaths.length > MAX_EXCLUSIONS_FOR_PATCH) {
		await rm(patchPath, { force: true });
		return { files, patchPath: null };
	}
	const { stdout: patch } = await runGit([...common, ...revs, ...pathspecs], {
		gitDir,
		env: ctx.env,
	});
	await mkdir(a.jobDir, { recursive: true });
	const tmpPath = `${patchPath}.${process.pid}.tmp`;
	await writeFile(tmpPath, patch);
	await rename(tmpPath, patchPath);
	return { files, patchPath };
}
