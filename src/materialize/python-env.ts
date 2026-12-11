import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
import { parse } from "smol-toml";
import { assertSha, type CacheContext } from "./cache.js";
import { GitError, runGit } from "./git.js";
import { isErrno, LockTimeoutError, withLock } from "./lock.js";
import {
	hasControlCharacter,
	listTree,
	type PythonSelection,
	selectPython,
} from "./manifests.js";
import { runTool, ToolError } from "./run-tool.js";

const MAX_SKIPPED_PACKAGES = 5;
const MISSING_WHEEL_RE =
	/Distribution `([^`=\s]+)==[^`]*`[^\n]*(?:no binary distribution|no wheels?|doesn't have a source distribution or wheel)/;
const CONFLICT_RE = /incompatible with the declared conflicts/;
const INCLUDE_RE =
	/^(?:(?:-r|-c)\s*|(?:--requirement|--constraint)(?:\s+|=))(\S+)/;
const INDEX_OPTION_RE =
	/^(?:--(?:index-url|extra-index-url|find-links|no-index)\b|-[if])/;
/** Default wait for an env build lock: longer than 7 sequential 10 minute uv runs. */
export const ENV_LOCK_TIMEOUT_MS = 90 * 60 * 1000;
const PYTHON_VERSION_RE = /^[A-Za-z]*[0-9][A-Za-z0-9._+-]*$/;
const DEGRADED_UNREADABLE = "degraded-unreadable";
const VCS_RE = /(?:^|[\s@])(?:git|hg|svn|bzr)\+/;
const DIRECT_REFERENCE_RE = /^\S+\s*@\s*(\S+)/;
const PASSTHROUGH_ENV = new Set([
	"PATH",
	"HOME",
	"XDG_CACHE_HOME",
	"XDG_CONFIG_HOME",
	"XDG_DATA_HOME",
	"XDG_STATE_HOME",
	"LC_ALL",
	"LANG",
	"SSL_CERT_FILE",
	"SSL_CERT_DIR",
	"GIT_CONFIG_GLOBAL",
	"GIT_CONFIG_NOSYSTEM",
	"GIT_TERMINAL_PROMPT",
]);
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
	degraded: string[];
}

type Built = { ok: true; degraded: string[] } | { ok: false; reason: string };

const skipped = (pyroot: string | null, reason: string): PythonEnvResult => ({
	status: "skipped",
	envDir: null,
	pyroot,
	reason,
	hit: false,
	degraded: [],
});

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
}

async function touch(path: string): Promise<void> {
	const now = new Date();
	try {
		await utimes(path, now, now);
	} catch (error) {
		if (!isErrno(error, "ENOENT")) throw error;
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

type Toml = Record<string, unknown>;

function parseToml(text: string): Toml | null {
	try {
		return parse(text);
	} catch {
		return null;
	}
}

const asTable = (value: unknown): Toml | null =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Toml)
		: null;

/**
 * True when the `[project]` table declares `dependencies` statically, that is
 * the key exists as an array and `dynamic` does not list it. Unparseable TOML
 * is not static.
 */
export function hasStaticDependencies(pyproject: string): boolean {
	const project = asTable(parseToml(pyproject)?.project);
	if (project === null || !Array.isArray(project.dependencies)) return false;
	return !(
		Array.isArray(project.dynamic) && project.dynamic.includes("dependencies")
	);
}

function pinnedVersion(bytes: Buffer): string | null | undefined {
	const first = bytes
		.toString("utf8")
		.split("\n")
		.map((line) => line.replace(/#.*$/, "").trim())
		.find((line) => line !== "");
	if (first === undefined) return null;
	return PYTHON_VERSION_RE.test(first) ? first : undefined;
}

function compileDependenciesAreSafe(pyproject: string): boolean {
	const doc = parseToml(pyproject);
	if (doc === null) return false;
	const project = asTable(doc.project);
	const optional = asTable(project?.["optional-dependencies"]) ?? {};
	const groups = asTable(doc["dependency-groups"]) ?? {};
	const entries = [
		project?.dependencies,
		...Object.values(optional),
		...Object.values(groups),
	].flatMap((list) => (Array.isArray(list) ? list : []));
	const lines = entries.filter((e): e is string => typeof e === "string");
	return (
		classifyRequirements(new Map([["requirements.txt", lines.join("\n")]])) ===
		null
	);
}

function escapeSparse(path: string): string {
	return path.replaceAll(/[\\*?[\]]/g, String.raw`\$&`);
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

function escapesProject(literal: string): boolean {
	if (/\\u|\\U/.test(literal)) return true;
	const path = literal.trim().replaceAll("\\", "/");
	if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return true;
	return (
		posix.normalize(path).startsWith("..") || path.split("/").includes("..")
	);
}

/**
 * True when a uv workspace `members` entry could reach outside the project:
 * absolute, drive-lettered or containing a `..` segment. TOML that does not
 * parse, or a members value that is not an array of strings, counts as
 * escaping, so the env is skipped.
 */
export function hasEscapingWorkspaceMember(pyproject: string): boolean {
	const doc = parseToml(pyproject);
	if (doc === null) return true;
	const uv = asTable(asTable(doc.tool)?.uv);
	const workspace = asTable(uv?.workspace);
	if (workspace === null || !("members" in workspace)) return false;
	const members = workspace.members;
	if (!Array.isArray(members)) return true;
	return members.some(
		(member) => typeof member !== "string" || escapesProject(member),
	);
}

function allowlistedEnv(env: Record<string, string>): Record<string, string> {
	return Object.fromEntries(
		Object.entries(env).filter(
			([key]) => PASSTHROUGH_ENV.has(key) || key.startsWith("UV_"),
		),
	);
}

/**
 * Returns the skip reason for staged requirements files, or null when they can
 * be installed: index options, editable or local-path entries, and `-r`/`-c`
 * includes outside the staged set are rejected.
 */
export function classifyRequirements(
	files: Map<string, string>,
): string | null {
	for (const text of files.values()) {
		for (const raw of text.split("\n")) {
			const line = raw.replace(/(^|\s)#.*$/, "").trim();
			if (INDEX_OPTION_RE.test(line)) return "requirements-index-option";
			if (VCS_RE.test(line)) return "requirements-vcs-or-path";
			const include = INCLUDE_RE.exec(line);
			if (include) {
				const target = posix.normalize(include[1] as string);
				if (!files.has(target)) return "requirements-include-missing";
			} else if (LOCAL_REQUIREMENT_RE.test(line)) {
				return "editable-or-local-path-requirement";
			} else {
				const target = DIRECT_REFERENCE_RE.exec(line)?.[1];
				if (target !== undefined && !/^https?:\/\//i.test(target)) {
					return "requirements-vcs-or-path";
				}
			}
		}
	}
	return null;
}

/**
 * Builds or reuses the hash-keyed uv Python env for `trustedSha` (spec
 * section 10a): the uv path for a `uv.lock`, else the requirements path, else
 * the compile path for a static `pyproject.toml`. Concurrent calls for one
 * envkey build once. Failed builds, unsupported repo shapes, git failures, lock
 * timeouts, filesystem errors (`fs-failed`) and a missing uv return `status: "skipped"` with a `reason`; only
 * invalid arguments throw. `degraded` lists what a ready env is missing
 * (skipped no-wheel packages, a dropped `--all-extras`).
 */
export async function ensurePythonEnv(
	ctx: CacheContext,
	a: {
		trustedSha: string;
		changedPaths: string[];
		runId: string;
		uvBin?: string;
		now?: () => Date;
		lockTimeoutMs?: number;
	},
): Promise<PythonEnvResult> {
	assertSha("trustedSha", a.trustedSha);
	assertRunId(ctx, a.runId);
	try {
		return await ensureUnguarded(ctx, a);
	} catch (error) {
		if (error instanceof GitError) {
			return skipped(null, `git-failed: ${lastErrorLine(error.stderr, error)}`);
		}
		if (error instanceof LockTimeoutError) {
			return skipped(null, `lock-timeout: ${error.message}`);
		}
		if (error instanceof ToolError) {
			return skipped(null, toolFailureReason(error, "uv-failed"));
		}
		if (isFsError(error)) {
			return skipped(null, `fs-failed: ${error.code} ${error.message}`);
		}
		throw error;
	}
}

function isFsError(err: unknown): err is NodeJS.ErrnoException {
	return (
		err instanceof Error &&
		"code" in err &&
		typeof err.code === "string" &&
		/^E[A-Z0-9]+$/.test(err.code)
	);
}

function isCheckedOutWith(pyroot: string, dir: string): boolean {
	if (pyroot === "." || dir === ".") return true;
	return (
		dir === pyroot ||
		dir.startsWith(`${pyroot}/`) ||
		pyroot.startsWith(`${dir}/`)
	);
}

function assertRunId(ctx: CacheContext, runId: string): void {
	ctx.layout.jobDir(runId);
}

function lastErrorLine(stderr: string, err: Error): string {
	const lines = stderr
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	const line =
		[...lines].reverse().find((l) => l.startsWith("error:")) ??
		lines.at(-1) ??
		err.message;
	return line.slice(0, 200);
}

function toolFailureReason(err: ToolError, stage: string): string {
	if (err.code === "ENOENT") return "uv-not-found";
	if (err.details.timedOutMs !== undefined) return "uv-timeout";
	if (err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
		return "uv-output-overflow";
	}
	if (err.signal !== null) return "uv-killed";
	const detail =
		err.stderr.trim() === ""
			? `exit ${err.exitCode}`
			: lastErrorLine(err.stderr, err);
	return `${stage}: ${detail}`;
}

async function ensureUnguarded(
	ctx: CacheContext,
	a: {
		trustedSha: string;
		changedPaths: string[];
		runId: string;
		uvBin?: string;
		now?: () => Date;
		lockTimeoutMs?: number;
	},
): Promise<PythonEnvResult> {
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
	if (selection === null) {
		const unsupported = tree.some(
			(p) =>
				posix.basename(p) === "uv.lock" &&
				hasControlCharacter(posix.dirname(p)),
		);
		return skipped(null, unsupported ? "unsupported-path" : reasonIfNone);
	}

	const inRoot = (name: string) =>
		selection.pyroot === "." ? name : `${selection.pyroot}/${name}`;
	const pythonVersion = tree.includes(inRoot(".python-version"))
		? await gitShow(ctx, a.trustedSha, inRoot(".python-version"))
		: Buffer.alloc(0);
	if (selection.format !== "uv" && pinnedVersion(pythonVersion) === undefined) {
		return skipped(selection.pyroot, "unsupported-python-version");
	}

	const uvEnvBase = {
		...allowlistedEnv(ctx.env),
		UV_CACHE_DIR: join(layout.root, "uv-cache"),
		UV_NO_CONFIG: "1",
		UV_PYTHON_DOWNLOADS: "never",
		UV_NO_PROGRESS: "1",
		NO_COLOR: "1",
	};
	const version = (
		await runTool(uvBin, ["--version"], { env: uvEnvBase })
	).stdout.trim();

	const checkedOutProjects =
		selection.format === "uv"
			? tree
					.filter(
						(path) =>
							posix.basename(path) === "pyproject.toml" &&
							isCheckedOutWith(selection.pyroot, posix.dirname(path)),
					)
					.sort()
			: [];
	const manifests: (string | Buffer)[] = [];
	let pyproject = "";
	for (const file of [...selection.files, ...checkedOutProjects]) {
		const bytes = await gitShow(ctx, a.trustedSha, file);
		manifests.push(file, bytes);
		if (file === inRoot("pyproject.toml")) pyproject = bytes.toString("utf8");
	}
	if (selection.format === "uv" && hasEscapingWorkspaceMember(pyproject)) {
		return skipped(selection.pyroot, "unsupported-workspace-member");
	}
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
		async (): Promise<
			{ hit: boolean; degraded: string[] } | { reason: string }
		> => {
			if (await exists(join(envDir, ".ready"))) {
				await touch(join(envDir, ".last-used"));
				return { hit: true, degraded: await readDegraded(envDir) };
			}
			await rm(envDir, { recursive: true, force: true });
			await mkdir(layout.pyEnvsRoot(repoId), { recursive: true });
			await mkdir(layout.tmpDir, { recursive: true });
			let built: Built;
			let cleanup: string | null;
			try {
				built = await buildPythonEnv(ctx, selection, {
					trustedSha: a.trustedSha,
					uvBin,
					env,
					envDir,
					stage,
					pythonVersion,
				});
			} finally {
				cleanup = await removeStage(ctx, stage, selection.format === "uv");
			}
			if (built.ok && !(await exists(join(envDir, "bin", "python")))) {
				built = { ok: false, reason: "env-incomplete" };
			}
			if (!built.ok) {
				await rm(envDir, { recursive: true, force: true });
				return { reason: built.reason };
			}
			if (built.degraded.length > 0) {
				await writeFile(
					join(envDir, ".degraded"),
					JSON.stringify(built.degraded),
				);
			}
			const degraded =
				cleanup === null
					? built.degraded
					: [...built.degraded, `stage-cleanup-failed: ${cleanup}`];
			await touch(join(envDir, ".last-used"));
			await touch(join(envDir, ".ready"));
			return { hit: false, degraded };
		},
		a.lockTimeoutMs ?? ENV_LOCK_TIMEOUT_MS,
	);
	if ("reason" in outcome) return skipped(selection.pyroot, outcome.reason);
	return {
		status: "ready",
		envDir,
		pyroot: selection.pyroot,
		hit: outcome.hit,
		degraded: outcome.degraded,
	};
}

async function readDegraded(envDir: string): Promise<string[]> {
	try {
		const parsed: unknown = JSON.parse(
			await readFile(join(envDir, ".degraded"), "utf8"),
		);
		return Array.isArray(parsed) && parsed.every((v) => typeof v === "string")
			? parsed
			: [DEGRADED_UNREADABLE];
	} catch (error) {
		if (isErrno(error, "ENOENT")) return [];
		if (error instanceof SyntaxError) return [DEGRADED_UNREADABLE];
		throw error;
	}
}

async function removeStage(
	ctx: CacheContext,
	stage: string,
	isWorktree: boolean,
): Promise<string | null> {
	const problems: string[] = [];
	const attempt = async (fn: () => Promise<unknown>) => {
		try {
			await fn();
		} catch (error) {
			problems.push(error instanceof Error ? error.message : String(error));
		}
	};
	const gitDir = ctx.layout.cacheDir(ctx.repoId);
	await attempt(() =>
		withCacheLock(ctx, async () => {
			if (isWorktree) {
				await runGit(["worktree", "remove", "--force", stage], {
					gitDir,
					env: ctx.env,
				});
			}
			await rm(stage, { recursive: true, force: true });
			if (isWorktree) {
				await runGit(["worktree", "prune"], { gitDir, env: ctx.env });
			}
		}),
	);
	return problems.length === 0
		? null
		: lastErrorLine("", new Error(problems[0]));
}

interface BuildArgs {
	trustedSha: string;
	uvBin: string;
	env: Record<string, string>;
	envDir: string;
	stage: string;
	pythonVersion: Buffer;
}

async function buildPythonEnv(
	ctx: CacheContext,
	selection: PythonSelection,
	b: BuildArgs,
): Promise<Built> {
	try {
		if (selection.format === "uv") return await buildUv(ctx, selection, b);
		return await buildPip(ctx, selection, b);
	} catch (error) {
		if (error instanceof ToolError) {
			return { ok: false, reason: toolFailureReason(error, "uv-failed") };
		}
		throw error;
	}
}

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
			"--all-packages",
			"--all-groups",
			...(allExtras ? ["--all-extras"] : []),
			...skip.flatMap((pkg) => ["--no-install-package", pkg]),
		];
		try {
			await runTool(b.uvBin, args, { cwd: b.stage, env: b.env });
			return {
				ok: true,
				degraded: [
					...skip.map((pkg) => `no-install-package:${pkg}`),
					...(allExtras ? [] : ["all-extras-dropped"]),
				],
			};
		} catch (error) {
			if (!(error instanceof ToolError)) throw error;
			if (
				allExtras &&
				error.stderr.includes("incompatible with the declared conflicts")
			) {
				allExtras = false;
				continue;
			}
			const pkg = MISSING_WHEEL_RE.exec(error.stderr)?.[1];
			if (pkg === undefined) {
				return {
					ok: false,
					reason: toolFailureReason(error, "uv-sync-failed"),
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
	if (b.pythonVersion.length > 0) {
		await writeFile(join(b.stage, ".python-version"), b.pythonVersion);
	}
	let requirements = [...staged.keys()];
	if (selection.format === "compile") {
		if (!compileDependenciesAreSafe(staged.get("pyproject.toml") ?? "")) {
			return { ok: false, reason: "compile-vcs-or-path" };
		}
		try {
			await runTool(
				b.uvBin,
				[
					"pip",
					"compile",
					"--no-build",
					"--no-sources",
					"pyproject.toml",
					"-o",
					"requirements.txt",
				],
				{ cwd: b.stage, env: b.env },
			);
		} catch (error) {
			if (!(error instanceof ToolError)) throw error;
			return { ok: false, reason: toolFailureReason(error, "compile-failed") };
		}
		requirements = ["requirements.txt"];
	} else {
		const reason = classifyRequirements(staged);
		if (reason !== null) return { ok: false, reason };
	}
	const pin = pinnedVersion(b.pythonVersion);
	if (pin === undefined)
		return { ok: false, reason: "unsupported-python-version" };
	await runTool(
		b.uvBin,
		["venv", ...(pin === null ? [] : ["--python", pin]), b.envDir],
		{ cwd: b.stage, env: b.env },
	);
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
	} catch (error) {
		if (!(error instanceof ToolError)) throw error;
		return {
			ok: false,
			reason: toolFailureReason(error, "requirements-install-failed"),
		};
	}
	return { ok: true, degraded: [] };
}

/**
 * Environment for Serena and Pyright: with an env, `VIRTUAL_ENV` plus
 * `PATH="<imagePath>:<envDir>/bin"` (the env goes last so a wheel script
 * cannot shadow image tools such as `git`); without one, only the image `PATH` and no
 * `VIRTUAL_ENV`.
 */
export function pythonToolEnv(
	base: Record<string, string>,
	envDir: string | null,
	imagePath: string,
): Record<string, string> {
	const { VIRTUAL_ENV: _stale, ...rest } = base;
	if (envDir === null) return { ...rest, PATH: imagePath };
	return { ...rest, VIRTUAL_ENV: envDir, PATH: `${imagePath}:${envDir}/bin` };
}
