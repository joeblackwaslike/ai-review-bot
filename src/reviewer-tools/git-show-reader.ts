import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isolatedEnv } from "./git-env.js";
import type { BlobReader, BlobResult, Ref } from "./types.js";

const run = promisify(execFile);
const MAX_BYTES = 2 * 1024 * 1024;
const GIT_TIMEOUT_MS = 30_000;
const LFS_PREFIX = "version https://git-lfs.github.com/spec/v1";
const SHA = /^[0-9a-f]{40,64}$/;
const ABSENT_PATH =
	/does not exist|exists on disk, but not in|bad revision|Not a valid object name|invalid object name/i;

interface GitDir {
	path: string;
	env?: NodeJS.ProcessEnv | undefined;
}

async function git(
	dir: GitDir,
	args: string[],
	signal?: AbortSignal,
): Promise<Buffer> {
	const { stdout } = await run("git", args, {
		cwd: dir.path,
		env: dir.env ?? isolatedEnv(),
		encoding: "buffer",
		maxBuffer: MAX_BYTES + 1024,
		signal,
		timeout: GIT_TIMEOUT_MS,
		killSignal: "SIGKILL",
	});
	return stdout;
}

function isAbsentPath(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const { code, stderr } = err as { code?: unknown; stderr?: unknown };
	return code === 128 && ABSENT_PATH.test(String(stderr));
}

function rethrowIfCancelled(err: unknown, signal?: AbortSignal): void {
	const killed = (err as { killed?: unknown } | null)?.killed === true;
	if (signal?.aborted || killed) throw err;
}

function isGitlinkMiss(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const { code, stderr } = err as { code?: unknown; stderr?: unknown };
	return code === 128 && /could not get object info/i.test(String(stderr));
}

async function isGitlink(
	dir: GitDir,
	sha: string,
	path: string,
	signal?: AbortSignal,
): Promise<boolean> {
	try {
		const out = await git(
			dir,
			["--literal-pathspecs", "ls-tree", sha, "--", path],
			signal,
		);
		return out.toString().startsWith("160000 commit ");
	} catch (error) {
		rethrowIfCancelled(error, signal);
		return false;
	}
}

async function objectType(
	dir: GitDir,
	rev: string,
	signal?: AbortSignal,
): Promise<string> {
	return (await git(dir, ["cat-file", "-t", rev], signal)).toString().trim();
}

async function pathIsAbsent(
	dir: GitDir,
	sha: string,
	path: string,
	signal?: AbortSignal,
): Promise<boolean> {
	await objectType(dir, `${sha}^{tree}`, signal);
	const segments = path.split("/");
	for (let i = 1; i < segments.length; i++) {
		const prefix = segments.slice(0, i).join("/");
		let type: string;
		try {
			type = await objectType(dir, `${sha}:${prefix}`, signal);
		} catch (error) {
			if (isAbsentPath(error)) return true;
			if (isGitlinkMiss(error) && (await isGitlink(dir, sha, prefix, signal))) {
				return true;
			}
			throw error;
		}
		if (type !== "tree") return true;
	}
	return true;
}

function requireSha(label: string, sha: string): void {
	if (!SHA.test(sha)) {
		throw new Error(`${label} must be a lowercase hex object id, got "${sha}"`);
	}
}

/** BlobReader that reads both refs from a repo's object store with `git cat-file`, in `env` (default: a minimal isolated one, read at each call; pass an environment with the bot's git config when the repo is a blobless clone that fetches missing blobs on demand); used by the read_file tests now and by the replay CLI in PR 6 of the reviewer-tools stack. */
export function gitShowReader(
	path: string,
	shas: { baseSha: string; headSha: string },
	env?: NodeJS.ProcessEnv,
): BlobReader {
	requireSha("baseSha", shas.baseSha);
	requireSha("headSha", shas.headSha);
	const dir: GitDir = { path, env };
	return {
		async read(
			ref: Ref,
			path: string,
			signal?: AbortSignal,
		): Promise<BlobResult> {
			if (ref !== "base" && ref !== "head") {
				throw new Error(`ref must be "base" or "head", got "${String(ref)}"`);
			}
			const sha = ref === "base" ? shas.baseSha : shas.headSha;
			const rev = `${sha}:${path}`;
			let type: string;
			try {
				type = await objectType(dir, rev, signal);
			} catch (error) {
				if (isGitlinkMiss(error) && (await isGitlink(dir, sha, path, signal))) {
					return { kind: "submodule" };
				}
				if (
					isAbsentPath(error) &&
					(await pathIsAbsent(dir, sha, path, signal))
				) {
					return { kind: "missing" };
				}
				throw error;
			}
			if (type === "tree") return { kind: "directory" };
			if (type === "commit") return { kind: "submodule" };
			const bytes = Number(
				(await git(dir, ["cat-file", "-s", rev], signal)).toString(),
			);
			if (bytes > MAX_BYTES) return { kind: "too_large", bytes };
			const buf = await git(dir, ["cat-file", "blob", rev], signal);
			if (buf.includes(0)) return { kind: "binary" };
			const text = new TextDecoder("utf-8").decode(buf);
			if (text.startsWith(LFS_PREFIX)) return { kind: "lfs_pointer" };
			return { kind: "text", text, bytes };
		},
	};
}
