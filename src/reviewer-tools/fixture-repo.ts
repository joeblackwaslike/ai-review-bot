import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { isolatedEnv } from "./git-env.js";

const run = promisify(execFile);

interface FixtureOptions {
	symlinks?: Record<string, string>;
	second?: Record<string, string | Buffer | null>;
	gitlinks?: Record<string, string>;
}

async function git(dir: string, ...args: string[]): Promise<string> {
	const { stdout } = await run(
		"git",
		[
			"-c",
			"user.name=t",
			"-c",
			"user.email=t@t",
			"-c",
			"core.hooksPath=/dev/null",
			...args,
		],
		{ cwd: dir, env: isolatedEnv() },
	);
	return stdout.trim();
}

async function put(
	dir: string,
	rel: string,
	content: string | Buffer,
): Promise<void> {
	const full = join(dir, rel);
	await mkdir(dirname(full), { recursive: true });
	await rm(full, { force: true });
	await writeFile(full, content);
}

async function stageGitlinks(
	dir: string,
	gitlinks: Record<string, string>,
): Promise<void> {
	for (const [rel, sha] of Object.entries(gitlinks)) {
		await git(
			dir,
			"update-index",
			"--add",
			"--cacheinfo",
			`160000,${sha},${rel}`,
		);
	}
}

/** Build a real git repo in a temp dir with a base commit (`files`, `symlinks`, `gitlinks` as path to commit sha) and a head commit (`second`; null deletes) that keeps the gitlinks. */
export async function makeFixtureRepo(
	files: Record<string, string | Buffer>,
	opts: FixtureOptions = {},
): Promise<{ dir: string; baseSha: string; headSha: string }> {
	const dir = await mkdtemp(join(tmpdir(), "reviewer-tools-"));
	try {
		await git(dir, "init", "-q", "-b", "main");
		await git(dir, "config", "commit.gpgsign", "false");
		for (const [rel, content] of Object.entries(files)) {
			await put(dir, rel, content);
		}
		for (const [rel, target] of Object.entries(opts.symlinks ?? {})) {
			await mkdir(dirname(join(dir, rel)), { recursive: true });
			await symlink(target, join(dir, rel));
		}
		await git(dir, "add", "-A");
		await stageGitlinks(dir, opts.gitlinks ?? {});
		await git(dir, "commit", "-q", "--allow-empty", "-m", "base");
		const baseSha = await git(dir, "rev-parse", "HEAD");
		for (const [rel, content] of Object.entries(opts.second ?? {})) {
			if (content === null) await rm(join(dir, rel), { force: true });
			else await put(dir, rel, content);
		}
		await git(dir, "add", "-A");
		await stageGitlinks(dir, opts.gitlinks ?? {});
		await git(dir, "commit", "-q", "--allow-empty", "-m", "head");
		const headSha = await git(dir, "rev-parse", "HEAD");
		return { dir, baseSha, headSha };
	} catch (error) {
		await rm(dir, { recursive: true, force: true });
		throw error;
	}
}
