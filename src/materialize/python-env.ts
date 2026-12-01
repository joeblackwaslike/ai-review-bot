import { createHash } from "node:crypto";
import { mkdir, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { runGit } from "./git.js";
import { withLock } from "./lock.js";
import { listTree, type PythonSelection, selectPython } from "./manifests.js";
import { runTool, ToolError } from "./run-tool.js";

const MAX_SKIPPED_PACKAGES = 5;
const MISSING_WHEEL_RE =
	/Distribution `([^`=\s]+)==[^`]*`[^\n]*(?:no binary distribution|no wheels?|doesn't have a source distribution or wheel)/;
const CONFLICT_RE = /incompatible with the declared conflicts/;
const INCLUDE_RE = /^(?:-r|--requirement|-c|--constraint)(?:\s+|=)(\S+)/;
const LOCAL_REQUIREMENT_RE =
	/^(?:-e\b|--editable\b|\.{1,2}(?:\/|$)|\/|file:)|@\s*file:/;
const UV_FLAGS = "frozen,no-install-local,no-build,all-groups,all-extras";
const PIP_FLAGS = "no-build";
const COMPILE_FLAGS = "compile,no-build";

/** Outcome of `ensurePythonEnv`; `reason` names why Python deps were skipped. */
export interface PythonEnvResult {
	status: "ready" | "skipped";
	envDir: string | null;
	pyroot: string | null;
	reason?: string;
	hit: boolean;
}

type Built = { ok: true } | { ok: false; reason: string };

const skipped = (pyroot: string | null, reason: string): PythonEnvResult => ({
	status: "skipped",
	envDir: null,
	pyroot,
	reason,
	hit: false,
});

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (err) {
		if (err instanceof Error && "code" in err && err.code === "ENOENT") {
			return false;
		}
		throw err;
	}
}

async function touch(path: string): Promise<void> {
	const now = new Date();
	try {
		await utimes(path, now, now);
	} catch (err) {
		if (!(err instanceof Error && "code" in err && err.code === "ENOENT")) {
			throw err;
		}
		await writeFile(path, "");
	}
}

async function gitShow(
	ctx: CacheContext,
	sha: string,
	path: string,
): Promise<Buffer> {
	return withCacheLock(ctx, async () => {
		const { stdout } = await runGit(["show", `${sha}:${path}`], {
			gitDir: ctx.layout.cacheDir(ctx.repoId),
			env: ctx.env,
		});
		return stdout;
	});
}

const withCacheLock = <T>(ctx: CacheContext, fn: () => Promise<T>) =>
	withLock(ctx.layout.lockDir, `${ctx.repoId}.git`, fn);

function hasStaticDependencies(pyproject: string): boolean {
	const lines = pyproject.split("\n");
	const start = lines.findIndex((l) => /^\s*\[project\]\s*(?:#.*)?$/.test(l));
	if (start === -1) return false;
	const end = lines.findIndex(
		(l, i) => i > start && /^\s*\[/.test(l) && !/^\s*\[\s*$/.test(l),
	);
	const table = lines.slice(start + 1, end === -1 ? undefined : end);
	const dynamic = table
		.join("\n")
		.match(/^\s*dynamic\s*=\s*\[([^\]]*)\]/m)?.[1];
	if (dynamic !== undefined && /["']dependencies["']/.test(dynamic)) {
		return false;
	}
	return table.some((l) => /^\s*dependencies\s*=/.test(l));
}

function escapeSparse(path: string): string {
	return path.replace(/[\\*?[\]]/g, "\\$&").replace(/^([#!])/, "\\$1");
}

function envkeyOf(parts: (string | Buffer)[]): string {
	const hash = createHash("sha256");
	for (const part of parts) {
		const bytes = Buffer.from(part);
		hash.update(`${bytes.length}:`);
		hash.update(bytes);
	}
	return hash.digest("hex").slice(0, 16);
}

function classifyRequirements(files: Map<string, string>): string | null {
	for (const text of files.values()) {
		for (const raw of text.split("\n")) {
			const line = raw.replace(/(^|\s)#.*$/, "").trim();
			const include = INCLUDE_RE.exec(line);
			if (include) {
				const target = posix.normalize(include[1] as string);
				if (!files.has(target)) return "requirements-include-missing";
			} else if (LOCAL_REQUIREMENT_RE.test(line)) {
				return "editable-or-local-path-requirement";
			}
		}
	}
	return null;
}

/**
 * Builds or reuses the hash-keyed uv Python env for `trustedSha` (spec
 * section 10a): the uv path for a `uv.lock`, else the requirements path, else
 * the compile path for a static `pyproject.toml`. Concurrent calls for one
 * envkey build once. Never throws for a failed build or an unsupported repo
 * shape; it returns `status: "skipped"` with a `reason` instead.
 */
export async function ensurePythonEnv(
	ctx: CacheContext,
	a: {
		trustedSha: string;
		changedPaths: string[];
		runId: string;
		uvBin?: string;
		now?: () => Date;
	},
): Promise<PythonEnvResult> {
	assertSha("trustedSha", a.trustedSha);
	ctx.layout.jobDir(a.runId);
	const uvBin = a.uvBin ?? "uv";
	const { layout, repoId } = ctx;

	const tree = await listTree(ctx, a.trustedSha);
	let selection = selectPython(tree, a.changedPaths);
	let reasonIfNone = "no-python-manifests";
	if (selection === null && tree.includes("pyproject.toml")) {
		const pyproject = await gitShow(ctx, a.trustedSha, "pyproject.toml");
		if (hasStaticDependencies(pyproject.toString("utf8"))) {
			selection = selectPython(tree, a.changedPaths, {
				staticDependencies: true,
			});
		} else {
			reasonIfNone = "pyproject-dependencies-not-static";
		}
	}
	if (selection === null) return skipped(null, reasonIfNone);

	const uvEnvBase = {
		...ctx.env,
		UV_CACHE_DIR: join(layout.root, "uv-cache"),
		UV_NO_CONFIG: "1",
		UV_PYTHON_DOWNLOADS: "never",
		UV_NO_PROGRESS: "1",
	};
	const version = (
		await runTool(uvBin, ["--version"], { env: uvEnvBase })
	).stdout.trim();

	const manifests: (string | Buffer)[] = [];
	for (const file of selection.files) {
		manifests.push(file, await gitShow(ctx, a.trustedSha, file));
	}
	const pythonVersionPath =
		selection.pyroot === "."
			? ".python-version"
			: `${selection.pyroot}/.python-version`;
	const pythonVersion =
		selection.format === "uv" && tree.includes(pythonVersionPath)
			? await gitShow(ctx, a.trustedSha, pythonVersionPath)
			: Buffer.alloc(0);
	const flags = {
		uv: UV_FLAGS,
		requirements: PIP_FLAGS,
		compile: COMPILE_FLAGS,
	}[selection.format];
	const date =
		selection.format === "compile"
			? (a.now ?? (() => new Date()))().toISOString().slice(0, 10)
			: "";
	const envkey = envkeyOf([
		selection.format,
		selection.pyroot,
		...manifests,
		pythonVersion,
		version,
		flags,
		`${process.platform}-${process.arch}`,
		date,
	]);
	const envDir = layout.pyEnvDir(repoId, envkey);
	const stage = join(layout.tmpDir, `pyenv-${a.runId}`);
	const env = { ...uvEnvBase, UV_PROJECT_ENVIRONMENT: envDir };

	const outcome = await withLock(
		layout.lockDir,
		`pyenv-${repoId}-${envkey}`,
		async (): Promise<{ hit: boolean; built: Built }> => {
			if (await exists(join(envDir, ".ready"))) {
				return { hit: true, built: { ok: true } };
			}
			await rm(envDir, { recursive: true, force: true });
			await mkdir(layout.pyEnvsRoot(repoId), { recursive: true });
			await mkdir(layout.tmpDir, { recursive: true });
			let built: Built;
			try {
				built = await buildPythonEnv(ctx, selection, {
					trustedSha: a.trustedSha,
					uvBin,
					env,
					envDir,
					stage,
				});
			} finally {
				await removeStage(ctx, stage);
			}
			if (built.ok) {
				await touch(join(envDir, ".ready"));
			} else {
				await rm(envDir, { recursive: true, force: true });
			}
			return { hit: false, built };
		},
	);
	if (!outcome.built.ok) return skipped(selection.pyroot, outcome.built.reason);
	await touch(join(envDir, ".last-used"));
	return {
		status: "ready",
		envDir,
		pyroot: selection.pyroot,
		hit: outcome.hit,
	};
}

async function removeStage(ctx: CacheContext, stage: string): Promise<void> {
	const gitDir = ctx.layout.cacheDir(ctx.repoId);
	await runGit(["worktree", "remove", "--force", stage], {
		gitDir,
		env: ctx.env,
	}).catch(() => {});
	await rm(stage, { recursive: true, force: true });
	await runGit(["worktree", "prune"], { gitDir, env: ctx.env }).catch(() => {});
}

interface BuildArgs {
	trustedSha: string;
	uvBin: string;
	env: Record<string, string>;
	envDir: string;
	stage: string;
}

async function buildPythonEnv(
	ctx: CacheContext,
	selection: PythonSelection,
	b: BuildArgs,
): Promise<Built> {
	try {
		if (selection.format === "uv") return await buildUv(ctx, selection, b);
		return await buildPip(ctx, selection, b);
	} catch (err) {
		if (err instanceof ToolError && err.code !== "ENOENT") {
			return { ok: false, reason: `uv-failed: ${firstLine(err.stderr)}` };
		}
		throw err;
	}
}

const firstLine = (text: string) =>
	(text.split("\n").find((l) => l.trim() !== "") ?? "").trim().slice(0, 200);

async function buildUv(
	ctx: CacheContext,
	selection: PythonSelection,
	b: BuildArgs,
): Promise<Built> {
	const gitDir = ctx.layout.cacheDir(ctx.repoId);
	const root = selection.pyroot;
	await withCacheLock(ctx, async () => {
		await rm(b.stage, { recursive: true, force: true });
		await runGit(["worktree", "prune"], { gitDir, env: ctx.env });
		await runGit(
			["worktree", "add", "--no-checkout", "--detach", b.stage, b.trustedSha],
			{ gitDir, env: ctx.env },
		);
		const prefix = root === "." ? "" : `/${escapeSparse(root)}`;
		await runGit(
			[
				"sparse-checkout",
				"set",
				"--no-cone",
				`${prefix}/uv.lock`,
				"pyproject.toml",
				`${prefix}/.python-version`,
			],
			{ cwd: b.stage, env: ctx.env },
		);
		await runGit(["checkout", "--detach", b.trustedSha], {
			cwd: b.stage,
			env: ctx.env,
		});
	});

	const skip: string[] = [];
	let allExtras = true;
	for (;;) {
		const args = [
			"sync",
			"--project",
			join(b.stage, root),
			"--frozen",
			"--no-install-local",
			"--no-build",
			"--all-groups",
			...(allExtras ? ["--all-extras"] : []),
			...skip.flatMap((pkg) => ["--no-install-package", pkg]),
		];
		try {
			await runTool(b.uvBin, args, { cwd: b.stage, env: b.env });
			return { ok: true };
		} catch (err) {
			if (!(err instanceof ToolError) || err.code === "ENOENT") throw err;
			if (allExtras && CONFLICT_RE.test(err.stderr)) {
				allExtras = false;
				continue;
			}
			const pkg = MISSING_WHEEL_RE.exec(err.stderr)?.[1];
			if (pkg === undefined) {
				return {
					ok: false,
					reason: `uv-sync-failed: ${firstLine(err.stderr)}`,
				};
			}
			if (skip.includes(pkg) || skip.length >= MAX_SKIPPED_PACKAGES) {
				return { ok: false, reason: "no-wheel" };
			}
			skip.push(pkg);
		}
	}
}

async function buildPip(
	ctx: CacheContext,
	selection: PythonSelection,
	b: BuildArgs,
): Promise<Built> {
	await rm(b.stage, { recursive: true, force: true });
	await mkdir(b.stage, { recursive: true });
	const staged = new Map<string, string>();
	for (const file of selection.files) {
		const bytes = await gitShow(ctx, b.trustedSha, file);
		await writeFile(join(b.stage, file), bytes);
		staged.set(file, bytes.toString("utf8"));
	}
	let requirements = [...staged.keys()];
	if (selection.format === "compile") {
		try {
			await runTool(
				b.uvBin,
				[
					"pip",
					"compile",
					"--no-build",
					"pyproject.toml",
					"-o",
					"requirements.txt",
				],
				{ cwd: b.stage, env: b.env },
			);
		} catch (err) {
			if (!(err instanceof ToolError) || err.code === "ENOENT") throw err;
			return { ok: false, reason: "compile-failed" };
		}
		requirements = ["requirements.txt"];
	} else {
		const reason = classifyRequirements(staged);
		if (reason !== null) return { ok: false, reason };
	}
	await runTool(b.uvBin, ["venv", b.envDir], { cwd: b.stage, env: b.env });
	try {
		await runTool(
			b.uvBin,
			[
				"pip",
				"install",
				"--python",
				b.envDir,
				"--no-build",
				...requirements.flatMap((f) => ["-r", f]),
			],
			{ cwd: b.stage, env: b.env },
		);
	} catch (err) {
		if (!(err instanceof ToolError) || err.code === "ENOENT") throw err;
		return { ok: false, reason: "requirements-install-failed" };
	}
	return { ok: true };
}

/**
 * Environment for Serena and Pyright: with an env, `VIRTUAL_ENV` plus
 * `PATH="<envDir>/bin:<imagePath>"`; without one, only the image `PATH` and no
 * `VIRTUAL_ENV`.
 */
export function pythonToolEnv(
	base: Record<string, string>,
	envDir: string | null,
	imagePath: string,
): Record<string, string> {
	const { VIRTUAL_ENV: _stale, ...rest } = base;
	if (envDir === null) return { ...rest, PATH: imagePath };
	return { ...rest, VIRTUAL_ENV: envDir, PATH: `${envDir}/bin:${imagePath}` };
}
