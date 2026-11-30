import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { isolatedEnv } from "./git-env.js";
import type { BlobReader, BlobResult, Ref } from "./types.js";

const run = promisify(execFile);
const MAX_BYTES = 2 * 1024 * 1024;
const LFS_PREFIX = "version https://git-lfs.github.com/spec/v1";

async function git(dir: string, args: string[]): Promise<Buffer> {
	const { stdout } = await run("git", args, {
		cwd: dir,
		env: isolatedEnv(),
		encoding: "buffer",
		maxBuffer: MAX_BYTES + 1024,
	});
	return stdout;
}

/** BlobReader that reads both refs from a repo's object store with `git cat-file`; used by the tests and by the replay CLI. */
export function gitShowReader(
	dir: string,
	shas: { baseSha: string; headSha: string },
): BlobReader {
	return {
		async read(ref: Ref, path: string): Promise<BlobResult> {
			const rev = `${ref === "base" ? shas.baseSha : shas.headSha}:${path}`;
			let type: string;
			try {
				type = (await git(dir, ["cat-file", "-t", rev])).toString().trim();
			} catch {
				return { kind: "missing" };
			}
			if (type === "tree") return { kind: "directory" };
			if (type === "commit") return { kind: "submodule" };
			const bytes = Number(
				(await git(dir, ["cat-file", "-s", rev])).toString(),
			);
			if (bytes > MAX_BYTES) return { kind: "too_large", bytes };
			const buf = await git(dir, ["cat-file", "blob", rev]);
			if (buf.subarray(0, 8000).includes(0)) return { kind: "binary" };
			const text = new TextDecoder("utf-8").decode(buf);
			if (text.startsWith(LFS_PREFIX)) return { kind: "lfs_pointer" };
			return { kind: "text", text, bytes };
		},
	};
}
