import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { runGit } from "./git.js";

/** Test-only handle on a local origin repo. */
export interface Origin {
	dir: string;
	url: string;
	env: Record<string, string>;
	commit(files: Record<string, string | Buffer>, msg: string): Promise<string>;
	branch(name: string, from: string | null): Promise<void>;
	setRef(ref: string, sha: string): Promise<void>;
	cleanup(): Promise<void>;
}

/** Test-only: a local origin served over `file://` so `--filter` is honored. */
export async function makeOrigin(): Promise<Origin> {
	const base = await mkdtemp(join(tmpdir(), "materialize-origin-"));
	try {
		return await initOrigin(base);
	} catch (error) {
		await rm(base, { recursive: true, force: true });
		throw error;
	}
}

async function initOrigin(base: string): Promise<Origin> {
	const dir = join(base, "origin");
	await mkdir(dir);
	const env: Record<string, string> = {
		HOME: base,
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_TERMINAL_PROMPT: "0",
		GIT_AUTHOR_NAME: "Fixture",
		GIT_AUTHOR_EMAIL: "fixture@example.invalid",
		GIT_COMMITTER_NAME: "Fixture",
		GIT_COMMITTER_EMAIL: "fixture@example.invalid",
	};
	const git = (args: string[]) => runGit(args, { cwd: dir, env });
	const text = async (args: string[]) =>
		(await git(args)).stdout.toString("utf8").trim();

	await git(["init", "-q", "-b", "main"]);
	await git(["config", "uploadpack.allowFilter", "true"]);
	await git(["config", "uploadpack.allowAnySHA1InWant", "true"]);

	return {
		dir,
		url: `file://${dir}`,
		env,
		async commit(files, msg) {
			for (const [path, content] of Object.entries(files)) {
				const full = join(dir, path);
				await mkdir(dirname(full), { recursive: true });
				await writeFile(full, content);
			}
			await git(["add", "-A"]);
			await git(["commit", "-q", "--allow-empty", "-m", msg]);
			return text(["rev-parse", "HEAD"]);
		},
		async branch(name, from) {
			if (from === null) {
				await git(["checkout", "-q", "--orphan", name]);
				await git(["rm", "-rfq", "--ignore-unmatch", "."]);
			} else {
				await git(["checkout", "-q", "-B", name, from]);
			}
		},
		async setRef(ref, sha) {
			await git(["update-ref", ref, sha]);
		},
		async cleanup() {
			await rm(base, { recursive: true, force: true });
		},
	};
}
