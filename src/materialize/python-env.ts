import { createHash } from "node:crypto";
import { mkdir, readFile, rm, stat, utimes, writeFile } from "node:fs/promises";
import { join, posix } from "node:path";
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
	} catch (err) {
		if (isErrno(err, "ENOENT")) return false;
		throw err;
	}
}

async function touch(path: string): Promise<void> {
	const now = new Date();
	try {
		await utimes(path, now, now);
	} catch (err) {
		if (!isErrno(err, "ENOENT")) throw err;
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

/**
 * True when the `[project]` table declares `dependencies` statically, that is
 * the key exists and `dynamic` does not list it.
 */
export function hasStaticDependencies(pyproject: string): boolean {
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
	return path.replace(/[\\*?[\]]/g, "\\$&");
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

interface Scanned<T> {
	value: T;
	end: number;
}

function readString(text: string, start: number): Scanned<string> | null {
	const quote = text[start] as string;
	const triple = text.startsWith(quote.repeat(3), start);
	const open = triple ? 3 : 1;
	let i = start + open;
	while (i < text.length) {
		if (quote === '"' && text[i] === "\\") {
			i += 2;
			continue;
		}
		if (triple ? text.startsWith(quote.repeat(3), i) : text[i] === quote) {
			return { value: text.slice(start + open, i), end: i + open };
		}
		if (!triple && text[i] === "\n") return null;
		i += 1;
	}
	return null;
}

function readStringArray(
	text: string,
	start: number,
): Scanned<string[]> | null {
	const literals: string[] = [];
	let depth = 1;
	let i = start;
	while (i < text.length) {
		const ch = text[i];
		if (ch === "#") {
			const eol = text.indexOf("\n", i);
			i = eol === -1 ? text.length : eol;
		} else if (ch === '"' || ch === "'") {
			const str = readString(text, i);
			if (str === null) return null;
			literals.push(str.value);
			i = str.end;
		} else {
			if (ch === "[") depth += 1;
			if (ch === "]") depth -= 1;
			i += 1;
			if (depth === 0) return { value: literals, end: i };
		}
	}
	return null;
}

function escapesProject(literal: string): boolean {
	if (/\\u|\\U/.test(literal)) return true;
	const path = literal.trim().replaceAll("\\", "/");
	if (path.startsWith("/") || /^[A-Za-z]:/.test(path)) return true;
	return (
		posix.normalize(path).startsWith("..") ||
		path.split("/").some((segment) => segment === "..")
	);
}

/**
 * True when a uv workspace `members` entry could reach outside the project:
 * absolute, drive-lettered, containing a `..` segment, or not parseable. It
 * scans the document string by string and comment by comment, so `]` inside a
 * literal or comment, dotted keys (`workspace.members`) and inline tables are
 * all seen. An unterminated or unreadable members array counts as escaping.
 */
export function hasEscapingWorkspaceMember(pyproject: string): boolean {
	let header = "";
	let lineStart = 0;
	let i = 0;
	while (i < pyproject.length) {
		const ch = pyproject[i];
		if (ch === "\n") {
			i += 1;
			lineStart = i;
		} else if (ch === "#") {
			const eol = pyproject.indexOf("\n", i);
			i = eol === -1 ? pyproject.length : eol;
		} else if (ch === '"' || ch === "'") {
			const str = readString(pyproject, i);
			if (str === null) return true;
			i = str.end;
		} else if (ch === "[" && pyproject.slice(lineStart, i).trim() === "") {
			const match = /^\[\[?([^\]\n]*)\]/.exec(pyproject.slice(i));
			header = (match?.[1] ?? "").replace(/["'\s]/g, "");
			i += match?.[0].length ?? 1;
		} else if (
			pyproject.startsWith("members", i) &&
			!/[\w-]/.test(pyproject[i - 1] ?? " ")
		) {
			const open = /^members\s*=\s*\[/.exec(pyproject.slice(i));
			if (open === null) {
				i += "members".length;
				continue;
			}
			const relevant =
				header === "tool.uv.workspace" ||
				pyproject.slice(lineStart, i).includes("workspace");
			const array = readStringArray(pyproject, i + open[0].length);
			if (array === null) return true;
			if (relevant && array.value.some(escapesProject)) return true;
			i = array.end;
		} else {
			i += 1;
		}
	}
	return false;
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
	} catch (err) {
		if (err instanceof GitError) {
			return skipped(null, `git-failed: ${lastErrorLine(err.stderr, err)}`);
		}
		if (err instanceof LockTimeoutError) {
			return skipped(null, `lock-timeout: ${err.message}`);
		}
		if (err instanceof ToolError) {
			return skipped(null, toolFailureReason(err, "uv-failed"));
		}
		if (isFsError(err)) {
			return skipped(null, `fs-failed: ${err.code} ${err.message}`);
		}
		throw err;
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

	const inRoot = (name: string) =>
		selection.pyroot === "." ? name : `${selection.pyroot}/${name}`;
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
	const pythonVersion =
		selection.format === "uv" && tree.includes(inRoot(".python-version"))
			? await gitShow(ctx, a.trustedSha, inRoot(".python-version"))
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
	} catch (err) {
		if (isErrno(err, "ENOENT")) return [];
		if (err instanceof SyntaxError) return [DEGRADED_UNREADABLE];
		throw err;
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
		} catch (err) {
			problems.push(err instanceof Error ? err.message : String(err));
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
		if (err instanceof ToolError) {
			return { ok: false, reason: toolFailureReason(err, "uv-failed") };
		}
		throw err;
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
		} catch (err) {
			if (!(err instanceof ToolError)) throw err;
			if (allExtras && CONFLICT_RE.test(err.stderr)) {
				allExtras = false;
				continue;
			}
			const pkg = MISSING_WHEEL_RE.exec(err.stderr)?.[1];
			if (pkg === undefined) {
				return { ok: false, reason: toolFailureReason(err, "uv-sync-failed") };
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
					"--no-sources",
					"pyproject.toml",
					"-o",
					"requirements.txt",
				],
				{ cwd: b.stage, env: b.env },
			);
		} catch (err) {
			if (!(err instanceof ToolError)) throw err;
			return { ok: false, reason: toolFailureReason(err, "compile-failed") };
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
		if (!(err instanceof ToolError)) throw err;
		return {
			ok: false,
			reason: toolFailureReason(err, "requirements-install-failed"),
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
