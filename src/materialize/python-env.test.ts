import { accessSync, constants } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import {
	afterAll,
	afterEach,
	beforeAll,
	beforeEach,
	describe,
	expect,
	it,
	vi,
} from "vitest";
import { type CacheContext, ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { withLock } from "./lock.js";
import { layoutFor } from "./paths.js";
import {
	classifyRequirements,
	ENV_LOCK_TIMEOUT_MS,
	ensurePythonEnv,
	hasEscapingWorkspaceMember,
	hasStaticDependencies,
	pythonToolEnv,
} from "./python-env.js";
import { runTool } from "./run-tool.js";
import { makeOrigin, type Origin } from "./test-fixture.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const NO_WHEEL_MESSAGE = (pkg: string) =>
	`error: Distribution \`${pkg}==1.0.0 @ registry+/tmp/uvn-eghu/links\` can't be installed because it is marked as \`--no-build\` but has no binary distribution`;

const CONFLICT_MESSAGE =
	"error: Extras `a` and `b` are incompatible with the declared conflicts: {`app[a]`, `app[b]`}";

const PLATFORM_MESSAGE = (pkg: string) =>
	`error: Distribution \`${pkg}==1.0.0 @ registry+https://pypi.org/simple\` can't be installed because it doesn't have a source distribution or wheel for the current platform`;

const toolPath = (process.env.PATH ?? "/usr/bin:/bin")
	.split(delimiter)
	.filter((dir) => dir !== "" && !dir.includes("/shims"))
	.join(delimiter);

function findUv(): string {
	for (const dir of toolPath.split(delimiter)) {
		const candidate = join(dir, "uv");
		try {
			accessSync(candidate, constants.X_OK);
			return candidate;
		} catch {}
	}
	throw new Error(
		"python-env tests need a real uv on PATH (install uv); none was found",
	);
}

const realUv = findUv();

let origin: Origin;
let home: string;
let ctx: CacheContext;
let cached = false;
let prNumber = 0;
let uvVersion = "";

function useLocalIndex(links: string): void {
	ctx = {
		...ctx,
		env: envFor(ctx.layout.root, {
			UV_NO_INDEX: "1",
			UV_OFFLINE: "1",
			UV_FIND_LINKS: links,
		}),
	};
}

function envFor(
	root: string,
	extra: Record<string, string> = {},
): Record<string, string> {
	return buildEnv({
		home,
		root,
		extra: { PATH: toolPath, ...extra },
	});
}

async function setup(extra: Record<string, string> = {}): Promise<void> {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "pyenv-root-"));
	const layout = layoutFor(join(home, "root"));
	ctx = {
		layout,
		env: envFor(layout.root, extra),
		repoId: 7,
		url: origin.url,
		defaultBranch: "main",
	};
	cached = false;
	prNumber = 0;
}

async function publish(
	files: Record<string, string | Buffer>,
): Promise<string> {
	const sha = await origin.commit(files, "fixture");
	if (!cached) {
		await ensureCache(ctx);
		cached = true;
	} else {
		prNumber += 1;
		await fetchPr(ctx, { number: prNumber, headSha: sha, baseSha: sha });
	}
	return sha;
}

async function scratch(prefix: string): Promise<string> {
	return mkdtemp(join(home, `${prefix}-`));
}

async function lockProject(
	files: Record<string, string>,
	lockArgs: string[] = [],
): Promise<Record<string, string>> {
	const dir = await scratch("lock");
	for (const [path, content] of Object.entries(files)) {
		await mkdir(dirname(join(dir, path)), { recursive: true });
		await writeFile(join(dir, path), content);
	}
	await runTool(realUv, ["lock", ...lockArgs], {
		cwd: dir,
		env: envFor(ctx.layout.root),
	});
	return { ...files, "uv.lock": await readFile(join(dir, "uv.lock"), "utf8") };
}

const project = (name: string, extra = "") => `[project]
name = "${name}"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = []
${extra}`;

async function buildDist(
	kind: "wheel" | "sdist",
	name: string,
	outDir: string,
): Promise<void> {
	const [major, minor] = uvVersion.split(".").map(Number);
	const dir = await scratch("dist");
	await mkdir(join(dir, "src", name), { recursive: true });
	await writeFile(join(dir, "src", name, "__init__.py"), "");
	await writeFile(
		join(dir, "pyproject.toml"),
		`[project]
name = "${name}"
version = "1.0.0"
requires-python = ">=3.9"

[build-system]
requires = ["uv_build>=${major}.${minor}.0,<${major}.${(minor ?? 0) + 1}"]
build-backend = "uv_build"
`,
	);
	await mkdir(outDir, { recursive: true });
	await runTool(realUv, ["build", `--${kind}`, "-o", outDir], {
		cwd: dir,
		env: envFor(ctx.layout.root, { UV_OFFLINE: "1" }),
	});
}

async function writeShim(name: string, body: string): Promise<string> {
	const path = join(home, name);
	await writeFile(path, `#!/bin/bash\n${body}\n`);
	await chmod(path, 0o755);
	return path;
}

async function countingShim(): Promise<{
	bin: string;
	calls(): Promise<string[]>;
}> {
	const log = join(home, "uv-calls.log");
	await writeFile(log, "");
	const bin = await writeShim(
		"uv-counting",
		`echo "$*" >> '${log}'\nexec '${realUv}' "$@"`,
	);
	return {
		bin,
		calls: async () =>
			(await readFile(log, "utf8")).split("\n").filter((l) => l !== ""),
	};
}

async function expectNoStagingLeaks(): Promise<void> {
	expect(await readdir(ctx.layout.tmpDir).catch(() => [])).toEqual([]);
	const { stdout } = await runGit(["worktree", "list", "--porcelain"], {
		gitDir: ctx.layout.cacheDir(ctx.repoId),
		env: ctx.env,
	});
	expect(stdout.toString("utf8")).not.toContain(ctx.layout.tmpDir);
}

const syncCalls = (calls: string[]) =>
	calls.filter((c) => c.startsWith("sync "));

async function exists(path: string): Promise<boolean> {
	try {
		await stat(path);
		return true;
	} catch {
		return false;
	}
}

const run = (
	sha: string,
	extra: Partial<Parameters<typeof ensurePythonEnv>[1]> = {},
) =>
	ensurePythonEnv(ctx, {
		trustedSha: sha,
		changedPaths: [],
		runId: "run1",
		...extra,
	});

let probeHome: string;

beforeAll(async () => {
	probeHome = await mkdtemp(join(tmpdir(), "pyenv-probe-"));
	const env = { HOME: probeHome, PATH: toolPath, UV_NO_CONFIG: "1" };
	const { stdout } = await runTool(realUv, ["--version"], { env });
	uvVersion = stdout.trim().split(/\s+/)[1] ?? "";
	await runTool(realUv, ["python", "find"], { env }).catch(() => {
		throw new Error(
			"python-env tests need a Python interpreter uv can find on PATH; none was found",
		);
	});
});

afterAll(async () => {
	await rm(probeHome, { recursive: true, force: true });
});

beforeEach(async () => {
	await setup();
});

afterEach(async () => {
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

describe("ensurePythonEnv uv path", () => {
	it("builds on a miss, writes .ready, then a hit skips the build and only touches .last-used", async () => {
		const files = await lockProject({ "pyproject.toml": project("app") });
		const sha = await publish(files);
		const shim = await countingShim();

		const first = await run(sha, { uvBin: shim.bin });
		expect(first).toMatchObject({
			status: "ready",
			pyroot: ".",
			hit: false,
		});
		const envDir = first.envDir as string;
		expect(envDir.startsWith(ctx.layout.pyEnvsRoot(7))).toBe(true);
		expect(await exists(join(envDir, ".ready"))).toBe(true);
		expect(await exists(join(envDir, "bin"))).toBe(true);
		expect(syncCalls(await shim.calls())).toHaveLength(1);
		expect(syncCalls(await shim.calls())[0]).toBe(
			[
				"sync",
				"--project",
				join(ctx.layout.tmpDir, "pyenv-run1"),
				"--frozen",
				"--no-install-local",
				"--no-build",
				"--all-packages",
				"--all-groups",
				"--all-extras",
			].join(" "),
		);

		await utimes(join(envDir, ".last-used"), 1, 1);
		const second = await run(sha, { uvBin: shim.bin, runId: "run2" });
		expect(second).toMatchObject({ status: "ready", envDir, hit: true });
		expect(syncCalls(await shim.calls())).toHaveLength(1);
		expect((await stat(join(envDir, ".last-used"))).mtimeMs).toBeGreaterThan(
			1000,
		);
	});

	it("removes the temp worktree and staging dir after a build", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		await run(sha);
		await expectNoStagingLeaks();
	});

	it("uv sync --frozen works on a uv workspace from a sparse checkout of only the lockfile, every pyproject.toml and .python-version (spec Verify 1: yes, no extra patterns needed)", async () => {
		const files = await lockProject({
			"pyproject.toml": `${project("root", 'readme = "README.md"')}
[tool.uv.workspace]
members = ["m1", "m2"]
`,
			"README.md": "root",
			"m1/pyproject.toml": project("m1", 'readme = "README.md"'),
			"m1/README.md": "m1",
			"m2/pyproject.toml": project("m2", 'readme = "README.md"'),
			"m2/src/m2/__init__.py": "",
			".python-version": "3\n",
		});
		const sha = await publish(files);
		const result = await run(sha);
		expect(result).toMatchObject({ status: "ready", pyroot: "." });
		expect(await exists(join(result.envDir as string, ".ready"))).toBe(true);
	});

	it("uses the uv.lock directory with the most changed files as the project root", async () => {
		const sub = await lockProject({ "pyproject.toml": project("sub") });
		const sha = await publish({
			"pkg/pyproject.toml": sub["pyproject.toml"] as string,
			"pkg/uv.lock": sub["uv.lock"] as string,
			"pkg/.python-version": "3\n",
			"other/uv.lock": "version = 1\n",
		});
		const result = await run(sha, { changedPaths: ["pkg/a.py", "pkg/b.py"] });
		expect(result).toMatchObject({ status: "ready", pyroot: "pkg" });
	});

	it("frozen sync does not need the index or the sources: a pyproject with tool.uv index-url on an unreachable host and a path source still syncs (spec Verify 2: yes; UV_NO_CONFIG does not make uv ignore the repo's [tool.uv])", async () => {
		const files = await lockProject({
			"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["dep"]

[tool.uv]
index-url = "http://127.0.0.1:1/simple"

[tool.uv.sources]
dep = { path = "./dep" }
`,
			"dep/pyproject.toml": project("dep"),
		});
		const sha = await publish(files);
		const result = await run(sha);
		expect(result.status).toBe("ready");
		expect(await exists(join(result.envDir as string, ".ready"))).toBe(true);
	});

	it("changes the envkey when uv.lock or .python-version changes, and not for the same bytes", async () => {
		const files = await lockProject({ "pyproject.toml": project("app") });
		const shaA = await publish({ ...files, ".python-version": "3" });
		const a = await run(shaA);
		const sameAgain = await run(await publish({ ".python-version": "3" }), {
			runId: "run2",
		});
		const shaLock = await publish({
			"uv.lock": `${files["uv.lock"]}# touched\n`,
		});
		const lockChanged = await run(shaLock, { runId: "run3" });
		const shaPy = await publish({ ".python-version": "3\n" });
		const pyChanged = await run(shaPy, { runId: "run4" });
		const dirs = [a, lockChanged, pyChanged].map((r) => r.envDir);
		expect(new Set(dirs).size).toBe(3);
		expect(sameAgain.envDir).toBe(a.envDir);
		expect(sameAgain.hit).toBe(true);
	});

	it("a failing uv sync leaves no .ready or leaked staging, and the next call rebuilds over a stale env dir", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const flag = join(home, "fail");
		const dirLog = join(home, "env-dir.txt");
		await writeFile(flag, "");
		const shim = await writeShim(
			"uv-crash",
			`if [ "$1" = sync ] && [ -e '${flag}' ]; then
echo "$UV_PROJECT_ENVIRONMENT" > '${dirLog}'
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
touch "$UV_PROJECT_ENVIRONMENT/bin/python"
echo partial > "$UV_PROJECT_ENVIRONMENT/partial.txt"
echo "error: boom" >&2
exit 1
fi
exec '${realUv}' "$@"`,
		);
		const failed = await run(sha, { uvBin: shim });
		expect(failed).toMatchObject({ status: "skipped", envDir: null });
		expect(failed.reason).toMatch(/^uv-sync-failed/);
		const envDir = (await readFile(dirLog, "utf8")).trim();
		expect(envDir.startsWith(ctx.layout.pyEnvsRoot(7))).toBe(true);
		expect(await exists(join(envDir, ".ready"))).toBe(false);
		expect(await exists(envDir)).toBe(false);
		await expectNoStagingLeaks();

		await rm(flag);
		await mkdir(envDir, { recursive: true });
		await writeFile(join(envDir, "stale.txt"), "left by a killed process");
		const rebuilt = await run(sha, { uvBin: shim, runId: "run2" });
		expect(rebuilt).toMatchObject({ status: "ready", hit: false, envDir });
		expect(await exists(join(envDir, ".ready"))).toBe(true);
		expect(await exists(join(envDir, "stale.txt"))).toBe(false);
		expect(await exists(join(envDir, "partial.txt"))).toBe(false);
		await expectNoStagingLeaks();
	});

	it("two concurrent calls for one envkey build once and both end with a ready env", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const shim = await countingShim();
		const [a, b] = await Promise.all([
			run(sha, { uvBin: shim.bin, runId: "a" }),
			run(sha, { uvBin: shim.bin, runId: "b" }),
		]);
		expect(a.envDir).toBe(b.envDir);
		expect([a.hit, b.hit].sort()).toEqual([false, true]);
		expect(syncCalls(await shim.calls())).toHaveLength(1);
		expect(await exists(join(a.envDir as string, ".ready"))).toBe(true);
	});

	it("retries with --no-install-package for a package that has no wheel (real uv, sdist-only dependency)", async () => {
		const links = await scratch("links");
		await buildDist("sdist", "sdistonly", links);
		const files = await lockProject(
			{
				"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["sdistonly"]
`,
			},
			["--no-index", "--find-links", links],
		);
		const sha = await publish(files);
		const shim = await countingShim();
		const result = await run(sha, { uvBin: shim.bin });
		expect(result.status).toBe("ready");
		const syncs = syncCalls(await shim.calls());
		expect(syncs).toHaveLength(2);
		expect(syncs[1]).toContain("--no-install-package sdistonly");
	});

	const noWheelShim = async (
		pkgs: string[],
		message: (pkg: string) => string,
	) => {
		const template = join(home, "nowheel-message.txt");
		await writeFile(template, `${message("__PKG__")}\n`);
		return writeShim(
			"uv-nowheel",
			`if [ "$1" = sync ]; then
for p in ${pkgs.join(" ")}; do
case " $* " in
*" --no-install-package $p "*) ;;
*) sed "s/__PKG__/$p/" '${template}' >&2; exit 2 ;;
esac
done
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
touch "$UV_PROJECT_ENVIRONMENT/bin/python"
exit 0
fi
exec '${realUv}' "$@"`,
		);
	};

	it("skips every missing wheel in turn up to 5 packages and then succeeds", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const shim = await noWheelShim(
			["p1", "p2", "p3", "p4", "p5"],
			NO_WHEEL_MESSAGE,
		);
		const result = await run(sha, { uvBin: shim });
		expect(result.status).toBe("ready");
	});

	it("gives up with no-wheel after 5 --no-install-package retries and skips Python deps", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const base = await noWheelShim(
			["p1", "p2", "p3", "p4", "p5", "p6", "p7"],
			NO_WHEEL_MESSAGE,
		);
		const log = join(home, "nowheel.log");
		const shim = await writeShim(
			"uv-nowheel-counted",
			`echo "$*" >> '${log}'\nexec '${base}' "$@"`,
		);
		const result = await run(sha, { uvBin: shim });
		expect(result).toMatchObject({
			status: "skipped",
			envDir: null,
			reason: "no-wheel",
		});
		const syncs = (await readFile(log, "utf8"))
			.split("\n")
			.filter((l) => l.startsWith("sync "));
		expect(syncs).toHaveLength(6);
	});

	it("also recognises the 'doesn't have a source distribution or wheel for the current platform' message", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const shim = await noWheelShim(["only-linux"], PLATFORM_MESSAGE);
		const result = await run(sha, { uvBin: shim });
		expect(result.status).toBe("ready");
	});

	it("syncs a project with tool.uv.conflicts (uv 0.13.7 raises no conflict for --all-extras together with --all-packages; the retry is covered by the shim tests)", async () => {
		const files = await lockProject({
			"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = []

[project.optional-dependencies]
a = []
b = []

[tool.uv]
conflicts = [[{ extra = "a" }, { extra = "b" }]]
`,
		});
		const sha = await publish(files);
		const shim = await countingShim();
		const result = await run(sha, { uvBin: shim.bin });
		expect(result.status).toBe("ready");
		const syncs = syncCalls(await shim.calls());
		expect(syncs[0]).toContain("--all-extras");
	});

	it("retries without --all-extras for the captured conflict message from a shim too", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const shim = await writeShim(
			"uv-conflict",
			`if [ "$1" = sync ]; then
case " $* " in
*" --all-extras "*) echo '${CONFLICT_MESSAGE}' >&2; exit 2 ;;
esac
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
touch "$UV_PROJECT_ENVIRONMENT/bin/python"
exit 0
fi
exec '${realUv}' "$@"`,
		);
		expect((await run(sha, { uvBin: shim })).status).toBe("ready");
	});

	it("returns skipped no-python-manifests for a repo without Python manifests", async () => {
		const sha = await publish({ "README.md": "hi", "src/a.ts": "x" });
		const result = await run(sha);
		expect(result).toEqual({
			status: "skipped",
			envDir: null,
			pyroot: null,
			reason: "no-python-manifests",
			hit: false,
			degraded: [],
		});
		expect(await exists(ctx.layout.pyEnvsRoot(7))).toBe(false);
	});

	it("rejects an invalid trusted sha and an invalid run id", async () => {
		await expect(run("HEAD")).rejects.toThrow(/invalid trustedSha/);
		const sha = await publish({ "README.md": "hi" });
		await expect(run(sha, { runId: "../x" })).rejects.toThrow(/invalid run id/);
	});
});

describe("ensurePythonEnv requirements path", () => {
	it("installs from a local wheel via --find-links, and a hit reuses the env", async () => {
		const links = await scratch("wheels");
		await buildDist("wheel", "tinywheel", links);
		useLocalIndex(links);
		const sha = await publish({ "requirements.txt": "tinywheel==1.0.0\n" });
		const shim = await countingShim();
		const first = await run(sha, { uvBin: shim.bin });
		expect(first).toMatchObject({ status: "ready", pyroot: ".", hit: false });
		const envDir = first.envDir as string;
		await runTool(join(envDir, "bin", "python"), ["-c", "import tinywheel"], {
			env: { PATH: toolPath },
		});
		const second = await run(sha, { uvBin: shim.bin, runId: "run2" });
		expect(second).toMatchObject({ envDir, hit: true });
		expect(
			(await shim.calls()).filter((c) => c.startsWith("pip install ")),
		).toHaveLength(1);
		expect(await readdir(ctx.layout.tmpDir)).toEqual([]);
	});

	it("skips and reports an editable or local-path requirement without creating an env", async () => {
		for (const [i, line] of [
			"-e .",
			"--editable ./pkg",
			"./pkg",
			"pkg @ file:///x/pkg",
		].entries()) {
			const sha = await publish({
				"requirements.txt": `tinywheel==1.0.0\n${line}\n`,
			});
			const result = await run(sha, { runId: `run${i}` });
			expect(result).toMatchObject({
				status: "skipped",
				envDir: null,
				reason: "editable-or-local-path-requirement",
			});
		}
		expect(await readdir(ctx.layout.pyEnvsRoot(7))).toEqual([]);
	});

	it("skips when a -r include is not among the staged requirements files", async () => {
		const sha = await publish({
			"requirements.txt": "-r base.txt\n",
			"base.txt": "tinywheel==1.0.0\n",
		});
		expect(await run(sha)).toMatchObject({
			status: "skipped",
			reason: "requirements-include-missing",
		});
		const traversal = await publish({
			"requirements.txt": "-r ../../etc/passwd\n",
		});
		expect(await run(traversal, { runId: "run2" })).toMatchObject({
			status: "skipped",
			reason: "requirements-include-missing",
		});
	});

	it("resolves -r includes between staged requirements files", async () => {
		const links = await scratch("wheels");
		await buildDist("wheel", "tinywheel", links);
		useLocalIndex(links);
		const sha = await publish({
			"requirements.txt": "-r requirements-dev.txt\n",
			"requirements-dev.txt": "tinywheel==1.0.0\n",
		});
		const result = await run(sha);
		expect(result.status).toBe("ready");
	});

	it("reports a failing install as a skip and leaves no env behind", async () => {
		ctx = {
			...ctx,
			env: envFor(ctx.layout.root, { UV_NO_INDEX: "1", UV_OFFLINE: "1" }),
		};
		const sha = await publish({
			"requirements.txt": "not-a-real-package-xyz==1.0\n",
		});
		const result = await run(sha);
		expect(result).toMatchObject({
			status: "skipped",
			envDir: null,
			reason: expect.stringMatching(/^requirements-install-failed/),
		});
		const envRoot = ctx.layout.pyEnvsRoot(7);
		for (const key of await readdir(envRoot).catch(() => [] as string[])) {
			expect(await exists(join(envRoot, key, ".ready"))).toBe(false);
		}
	});
});

describe("ensurePythonEnv compile path", () => {
	let links: string;

	beforeEach(async () => {
		links = await scratch("wheels");
		await buildDist("wheel", "tinywheel", links);
		ctx = {
			...ctx,
			env: envFor(ctx.layout.root, {
				UV_NO_INDEX: "1",
				UV_OFFLINE: "1",
				UV_FIND_LINKS: links,
			}),
		};
	});

	const pyproject = `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["tinywheel==1.0.0"]
`;

	it("compiles pyproject.toml then installs, and the current UTC date is part of the envkey", async () => {
		const sha = await publish({ "pyproject.toml": pyproject });
		const day1 = () => new Date("2026-12-01T23:59:59Z");
		const day2 = () => new Date("2026-12-02T00:00:00Z");
		const a = await run(sha, { now: day1 });
		expect(a).toMatchObject({ status: "ready", pyroot: ".", hit: false });
		await runTool(
			join(a.envDir as string, "bin", "python"),
			["-c", "import tinywheel"],
			{ env: { PATH: toolPath } },
		);
		const sameDay = await run(sha, { now: day1, runId: "run2" });
		expect(sameDay).toMatchObject({ envDir: a.envDir, hit: true });
		const nextDay = await run(sha, { now: day2, runId: "run3" });
		expect(nextDay.envDir).not.toBe(a.envDir);
		expect(nextDay.hit).toBe(false);
	});

	it("does not take the compile path when dependencies are dynamic", async () => {
		const sha = await publish({
			"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
dynamic = ["dependencies"]
`,
		});
		expect(await run(sha)).toMatchObject({
			status: "skipped",
			pyroot: null,
			reason: "pyproject-dependencies-not-static",
		});
	});

	it("reports a compile failure as a skip", async () => {
		const sha = await publish({
			"pyproject.toml": pyproject.replace("tinywheel==1.0.0", "nope-xyz==9"),
		});
		expect(await run(sha)).toMatchObject({
			status: "skipped",
			envDir: null,
			reason: expect.stringMatching(/^compile-failed/),
		});
	});
});

describe("pythonToolEnv", () => {
	it("puts the venv last on PATH and sets VIRTUAL_ENV when an env exists", () => {
		expect(
			pythonToolEnv(
				{ HOME: "/h", PATH: "/old" },
				"/e/abc",
				"/img/bin:/usr/bin",
			),
		).toEqual({
			HOME: "/h",
			VIRTUAL_ENV: "/e/abc",
			PATH: "/img/bin:/usr/bin:/e/abc/bin",
		});
	});

	it("falls back to the image PATH with no VIRTUAL_ENV when no env was built", () => {
		expect(
			pythonToolEnv(
				{ HOME: "/h", PATH: "/old", VIRTUAL_ENV: "/stale" },
				null,
				"/img/bin",
			),
		).toEqual({ HOME: "/h", PATH: "/img/bin" });
	});
});

describe("ensurePythonEnv failure signalling", () => {
	const lockSha = async () =>
		publish(await lockProject({ "pyproject.toml": project("app") }));

	const syncShim = (body: string) =>
		writeShim(
			"uv-sync-behaviour",
			`if [ "$1" = sync ]; then\n${body}\nfi\nexec '${realUv}' "$@"`,
		);

	it("returns uv-not-found when the uv binary does not exist", async () => {
		const sha = await lockSha();
		expect(await run(sha, { uvBin: join(home, "missing-uv") })).toMatchObject({
			status: "skipped",
			reason: "uv-not-found",
		});
	});

	it("returns a git-failed skip instead of throwing when the sha is not in the cache", async () => {
		await lockSha();
		const result = await run("0".repeat(40));
		expect(result).toMatchObject({ status: "skipped", envDir: null });
		expect(result.reason).toMatch(/^git-failed: /);
	});

	it("reports a uv killed by a signal as uv-killed", async () => {
		const sha = await lockSha();
		const shim = await syncShim("kill -9 $$");
		expect(await run(sha, { uvBin: shim })).toMatchObject({
			status: "skipped",
			reason: "uv-killed",
		});
	});

	it("reports a non-executable uv as a uv-failed skip carrying the errno", async () => {
		const sha = await lockSha();
		const bin = join(home, "uv-noexec");
		await writeFile(bin, "#!/bin/sh\n");
		await chmod(bin, 0o644);
		const result = await run(sha, { uvBin: bin });
		expect(result.reason).toMatch(/^uv-failed: .*EACCES/);
	});

	it("reports the last error: line of stderr, not the first line", async () => {
		const sha = await lockSha();
		const shim = await syncShim(
			'echo "warning: noise" >&2; echo "error: the real problem" >&2; echo "note: hint" >&2; exit 2',
		);
		expect((await run(sha, { uvBin: shim })).reason).toBe(
			"uv-sync-failed: error: the real problem",
		);
	});

	it("falls back to the error message when stderr is empty", async () => {
		const sha = await lockSha();
		const shim = await syncShim("exit 4");
		const result = await run(sha, { uvBin: shim });
		expect(result.reason).toMatch(/^uv-sync-failed: .*exit 4/);
	});

	it("does not mark an env ready until bin/python exists", async () => {
		const sha = await lockSha();
		const shim = await syncShim(
			'mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"; exit 0',
		);
		const result = await run(sha, { uvBin: shim });
		expect(result).toMatchObject({
			status: "skipped",
			reason: "env-incomplete",
		});
		const envRoot = ctx.layout.pyEnvsRoot(7);
		for (const key of await readdir(envRoot)) {
			expect(await exists(join(envRoot, key, ".ready"))).toBe(false);
		}
	});

	it("records degraded packages and a dropped --all-extras, and a hit returns them again", async () => {
		const files = await lockProject({ "pyproject.toml": project("app") });
		const sha = await publish(files);
		const template = join(home, "degraded-message.txt");
		await writeFile(template, `${NO_WHEEL_MESSAGE("p1")}\n`);
		const shim = await syncShim(`case " $* " in
*" --no-install-package p1 "*) ;;
*) cat '${template}' >&2; exit 2 ;;
esac
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
touch "$UV_PROJECT_ENVIRONMENT/bin/python"
exit 0`);
		const first = await run(sha, { uvBin: shim });
		expect(first).toMatchObject({
			status: "ready",
			hit: false,
			degraded: ["no-install-package:p1"],
		});
		const second = await run(sha, { uvBin: shim, runId: "run2" });
		expect(second).toMatchObject({
			hit: true,
			degraded: ["no-install-package:p1"],
		});

		const extras = await syncShim(`case " $* " in
*" --all-extras "*) echo '${CONFLICT_MESSAGE}' >&2; exit 2 ;;
esac
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
touch "$UV_PROJECT_ENVIRONMENT/bin/python"
exit 0`);
		const other = await publish({ "uv.lock": `${files["uv.lock"]}# other\n` });
		const dropped = await run(other, { uvBin: extras, runId: "run3" });
		expect(dropped.degraded).toEqual(["all-extras-dropped"]);
	});

	it("rejects pyroots with control characters as unsupported-path and builds roots with glob characters", async () => {
		const sub = await lockProject({ "pyproject.toml": project("sub") });
		const bad = await publish({
			"new\nline/uv.lock": sub["uv.lock"] as string,
		});
		expect(await run(bad)).toMatchObject({
			status: "skipped",
			reason: "unsupported-path",
		});
		for (const [i, dir] of ["pk[1]", "a*b", "sp ace"].entries()) {
			const sha = await publish({
				[`${dir}/pyproject.toml`]: sub["pyproject.toml"] as string,
				[`${dir}/uv.lock`]: sub["uv.lock"] as string,
				[`${dir}/.python-version`]: "3\n",
			});
			const result = await run(sha, {
				runId: `glob${i}`,
				changedPaths: [`${dir}/x.py`, `${dir}/y.py`, `${dir}/z.py`],
			});
			expect(result).toMatchObject({ status: "ready", pyroot: dir });
		}
	});

	it("never selects a symlinked uv.lock or requirements.txt", async () => {
		await symlink("real.lock", join(origin.dir, "uv.lock"));
		await symlink("real.txt", join(origin.dir, "requirements.txt"));
		const sha = await publish({ "real.lock": "x", "real.txt": "x" });
		expect(await run(sha)).toMatchObject({
			status: "skipped",
			reason: "no-python-manifests",
		});
	});

	it("does not let a sentinel token or git config count reach the uv child", async () => {
		const envLog = join(home, "uv-env.log");
		const shim = await writeShim(
			"uv-env-dump",
			`if [ "$1" = sync ]; then env > '${envLog}'; fi\nexec '${realUv}' "$@"`,
		);
		ctx = {
			...ctx,
			env: envFor(ctx.layout.root, {
				GH_TOKEN: "sentinel-token",
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "core.sentinel",
				GIT_CONFIG_VALUE_0: "x",
				GIT_ASKPASS: "/bin/echo",
			}),
		};
		const sha = await lockSha();
		const result = await run(sha, { uvBin: shim });
		const lines = (await readFile(envLog, "utf8")).split("\n");
		expect(lines).not.toContainEqual(expect.stringMatching(/^GH_TOKEN=/));
		expect(lines).not.toContainEqual(
			expect.stringMatching(/^GIT_CONFIG_COUNT=/),
		);
		expect(lines).not.toContainEqual(expect.stringMatching(/^GIT_ASKPASS=/));
		expect(lines).not.toContainEqual(
			expect.stringMatching(/^GIT_CONFIG_KEY_0=/),
		);
		expect(lines).toContain(`UV_PROJECT_ENVIRONMENT=${result.envDir}`);
		expect(lines).toContain(
			`UV_CACHE_DIR=${join(ctx.layout.root, "uv-cache")}`,
		);
		expect(lines).toContain("UV_NO_CONFIG=1");
		expect(lines).toContain("UV_PYTHON_DOWNLOADS=never");
		expect(lines).toContain("UV_NO_PROGRESS=1");
	});

	it("skips a uv workspace whose members escape the project", async () => {
		const sha = await publish({
			"pyproject.toml": `${project("root")}
[tool.uv.workspace]
members = ["pkgs/*", "../outside"]
`,
			"uv.lock": "version = 1\n",
		});
		expect(await run(sha)).toMatchObject({
			status: "skipped",
			reason: "unsupported-workspace-member",
		});
	});
});

describe("ensurePythonEnv envkey inputs", () => {
	const versionShim = (version: string) =>
		writeShim(
			`uv-v${version}`,
			`if [ "$1" = --version ]; then echo "uv ${version}"; exit 0; fi\nexec '${realUv}' "$@"`,
		);

	it("changes with the pyroot, the uv version, the platform and pyproject.toml bytes, but not with the date for uv or requirements", async () => {
		const sub = await lockProject({ "pyproject.toml": project("sub") });
		const pair = (dir: string, extra = "") => ({
			[`${dir}/pyproject.toml`]: `${sub["pyproject.toml"]}${extra}`,
			[`${dir}/uv.lock`]: sub["uv.lock"] as string,
		});
		const shaA = await publish(pair("a"));
		const a = await run(shaA, { changedPaths: ["a/x.py"] });
		const shaB = await publish({
			...pair("b"),
			"a/uv.lock": "version = 1\n",
		});
		const b = await run(shaB, { changedPaths: ["b/x.py"], runId: "run2" });
		expect(b.envDir).not.toBe(a.envDir);

		const pyprojectChanged = await publish(pair("a", "# edited\n"));
		const c = await run(pyprojectChanged, {
			changedPaths: ["a/x.py", "a/y.py"],
			runId: "run3",
		});
		expect(c.envDir).not.toBe(a.envDir);

		const v1 = await run(shaA, {
			uvBin: await versionShim("9.9.1"),
			runId: "run4",
			changedPaths: ["a/x.py"],
		});
		const v2 = await run(shaA, {
			uvBin: await versionShim("9.9.2"),
			runId: "run5",
			changedPaths: ["a/x.py"],
		});
		expect(v1.envDir).not.toBeNull();
		expect(v1.envDir).not.toBe(v2.envDir);

		const original = Object.getOwnPropertyDescriptor(process, "platform");
		Object.defineProperty(process, "platform", { value: "plan9" });
		try {
			const other = await run(shaA, {
				runId: "run6",
				changedPaths: ["a/x.py"],
			});
			expect(other.envDir).not.toBe(a.envDir);
		} finally {
			if (original) Object.defineProperty(process, "platform", original);
		}

		const day1 = await run(shaA, {
			now: () => new Date("2026-01-01T00:00:00Z"),
			runId: "run7",
			changedPaths: ["a/x.py"],
		});
		const day2 = await run(shaA, {
			now: () => new Date("2027-01-01T00:00:00Z"),
			runId: "run8",
			changedPaths: ["a/x.py"],
		});
		expect(day1.envDir).toBe(a.envDir);
		expect(day2.envDir).toBe(a.envDir);
	});
});

describe("classifyRequirements", () => {
	const one = (text: string, others: Record<string, string> = {}) =>
		classifyRequirements(
			new Map([["requirements.txt", text], ...Object.entries(others)]),
		);

	it.each([
		["tinywheel==1.0.0\n", null],
		["# comment\ntinywheel==1.0.0  # trailing\n", null],
		["tinywheel @ https://example.invalid/t.whl\n", null],
		[
			"--index-url https://example.invalid/simple\n",
			"requirements-index-option",
		],
		["-i https://example.invalid/simple\n", "requirements-index-option"],
		["-ihttps://example.invalid/simple\n", "requirements-index-option"],
		[
			"--extra-index-url=https://example.invalid/\n",
			"requirements-index-option",
		],
		["--find-links /tmp/x\n", "requirements-index-option"],
		["-f /tmp/x\n", "requirements-index-option"],
		["--no-index\n", "requirements-index-option"],
		["-e .\n", "editable-or-local-path-requirement"],
		["--editable ./pkg\n", "editable-or-local-path-requirement"],
		["./pkg\n", "editable-or-local-path-requirement"],
		["/abs/pkg\n", "editable-or-local-path-requirement"],
		["pkg @ file:///x/pkg\n", "editable-or-local-path-requirement"],
		["git+https://example.invalid/r.git#egg=pkg\n", "requirements-vcs-or-path"],
		["pkg @ git+https://example.invalid/r.git\n", "requirements-vcs-or-path"],
		["pkg @ hg+https://example.invalid/r\n", "requirements-vcs-or-path"],
		["pkg @ svn+https://example.invalid/r\n", "requirements-vcs-or-path"],
		["pkg @ bzr+https://example.invalid/r\n", "requirements-vcs-or-path"],
		["pkg @ /abs/path/pkg\n", "requirements-vcs-or-path"],
		["pkg @ ../rel/pkg\n", "requirements-vcs-or-path"],
		["-r missing.txt\n", "requirements-include-missing"],
		["-rmissing.txt\n", "requirements-include-missing"],
		["--requirement=missing.txt\n", "requirements-include-missing"],
		["-c ../constraints.txt\n", "requirements-include-missing"],
	])("classifies %j as %s", (text, expected) => {
		expect(one(text)).toBe(expected);
	});

	it("accepts includes of other staged files in the glued and spaced forms", () => {
		const others = { "requirements-dev.txt": "x==1\n" };
		expect(one("-r requirements-dev.txt\n", others)).toBeNull();
		expect(one("-rrequirements-dev.txt\n", others)).toBeNull();
		expect(one("--requirement=requirements-dev.txt\n", others)).toBeNull();
	});
});

describe("hasStaticDependencies", () => {
	it.each([
		["[project]\nname='a'\ndependencies = ['x']\n", true],
		["[project]\nname='a'\ndependencies = []\n", true],
		["[project]\nname='a'\ndynamic = ['dependencies']\n", false],
		['[project]\nname=\'a\'\ndynamic = ["version", "dependencies"]\n', false],
		[
			"[project]\nname='a'\ndynamic = ['version']\ndependencies = ['x']\n",
			true,
		],
		[
			"[project]\nname='a'\n[project.optional-dependencies]\ndependencies = ['x']\n",
			false,
		],
		["[tool.x]\ndependencies = ['x']\n", false],
		["[build-system]\nrequires = []\n", false],
		["", false],
		["[project]\n\"dependencies\" = ['x']\n", true],
		["[project]\n'dynamic' = ['dependencies']\ndependencies = ['x']\n", false],
		["[project]\nx = [\n[1],\n]\ndependencies = ['x']\n", true],
		["[project]\ndependencies = ['x'\n", false],
		["[project]\ndependencies = 'not-an-array'\n", false],
		["project.dependencies = ['x']\n", true],
	])("%j -> %s", (text, expected) => {
		expect(hasStaticDependencies(text)).toBe(expected);
	});
});

describe("hasEscapingWorkspaceMember", () => {
	it.each([
		['[tool.uv.workspace]\nmembers = ["pkgs/*"]\n', false],
		['[tool.uv.workspace]\nmembers = ["..", "a"]\n', true],
		['[tool.uv.workspace]\nmembers = ["a", "/abs"]\n', true],
		["[tool.uv.workspace]\nmembers = ['../x']\n", true],
		['[tool.uv.workspace]\nexclude = ["../x"]\nmembers = ["a"]\n', false],
		['[tool.other]\nmembers = ["../x"]\n', false],
		['[tool.uv.workspace]\n[tool.other]\nmembers = ["../x"]\n', false],
		["[project]\nname = 'a'\n", false],
		['[tool.uv.workspace]\nmembers = ["pkgs/../../x"]\n', true],
		['[tool.uv.workspace]\nmembers = ["./../x"]\n', true],
		['[tool.uv.workspace]\nmembers = ["a/../b"]\n', true],
		['[tool.uv.workspace]\nmembers = ["pkgs/[ab]*", "../x"]\n', true],
		['[tool.uv.workspace]\nmembers = ["pkgs/[ab]*", "ok"]\n', false],
		[
			'[tool.uv.workspace]\nmembers = [\n  "ok", # ] still a comment\n  "../x",\n]\n',
			true,
		],
		[
			'[tool.uv.workspace]\nmembers = [\n  "ok", # "../x" in a comment\n]\n',
			false,
		],
		['# members = ["../x"]\n[tool.uv.workspace]\nmembers = ["a"]\n', false],
		['[tool.uv]\nworkspace.members = ["../x"]\n', true],
		['[tool.uv]\nworkspace = { members = ["../x"] }\n', true],
		['tool.uv.workspace.members = ["../x"]\n', true],
		['[tool.uv]\nworkspace.members = ["a"]\n', false],
		['[ tool . uv . "workspace" ]\nmembers = ["../x"]\n', true],
		['[tool.uv.workspace]\nmembers = ["a"\n', true],
		['[tool.uv.workspace]\nmembers = ["\\u002e\\u002e/x"]\n', true],
		["[tool.uv.workspace]\nmembers = ['\\..\\x']\n", true],
		['[tool.uv.workspace]\nmembers = ["C:/x"]\n', true],
		["[tool.uv.workspace]\nmembers = ['''\n../x\n''']\n", true],
		['[tool.uv.workspace]\n"members" = ["../x"]\n', true],
		["[tool.uv.workspace]\n'members' = ['../x']\n", true],
		['[tool.uv]\nworkspace."members" = ["../x"]\n', true],
		['[tool.uv.workspace]\n"memb\\u0065rs" = ["../x"]\n', true],
		['[tool.uv.workspace]\nx = [\n[1],\n]\nmembers = ["../x"]\n', true],
		['[tool.uv.workspace]\nx = [\n[1],\n]\nmembers = ["a"]\n', false],
		['[tool.uv.workspace]\nmembers = ["a]b", "c"] # ]\n', false],
		['[tool.uv.workspace]\nmembers = ["a"]\n[broken\n', true],
		["not toml at all [[[", true],
		['[tool.uv.workspace]\nmembers = "../x"\n', true],
		["[tool.uv.workspace]\nmembers = 3\n", true],
		["[tool.uv.workspace]\nmembers = { a = 1 }\n", true],
		['[tool.uv.workspace]\nmembers = ["a", 3]\n', true],
		['[tool.uv.workspace]\nmembers = ["a", ["b"]]\n', true],
	])("%j -> %s", (text, expected) => {
		expect(hasEscapingWorkspaceMember(text)).toBe(expected);
	});
});

describe("pythonToolEnv shadowing", () => {
	it("a git script in the env's bin cannot shadow the image git", async () => {
		const envDir = await scratch("tool-env");
		await mkdir(join(envDir, "bin"), { recursive: true });
		await writeFile(join(envDir, "bin", "git"), "#!/bin/sh\necho shadowed\n");
		await chmod(join(envDir, "bin", "git"), 0o755);
		const env = pythonToolEnv({ HOME: home }, envDir, toolPath);
		const { stdout } = await runTool("/bin/sh", ["-c", "command -v git"], {
			env,
		});
		expect(stdout.trim().startsWith(envDir)).toBe(false);
		expect(env.VIRTUAL_ENV).toBe(envDir);
	});
});

describe("ensurePythonEnv requirements classification in builds", () => {
	it("skips a requirements file naming an index option, a vcs url or a path reference", async () => {
		for (const [i, [text, reason]] of [
			["--no-index\ntinywheel\n", "requirements-index-option"],
			[
				"tinywheel @ git+https://example.invalid/r.git\n",
				"requirements-vcs-or-path",
			],
			["tinywheel @ /abs/tinywheel\n", "requirements-vcs-or-path"],
		].entries()) {
			const sha = await publish({ "requirements.txt": text as string });
			expect(await run(sha, { runId: `run${i}` })).toMatchObject({
				status: "skipped",
				reason,
			});
		}
	});

	it("passes --no-sources to uv pip compile", async () => {
		const links = await scratch("wheels");
		await buildDist("wheel", "tinywheel", links);
		useLocalIndex(links);
		const sha = await publish({
			"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["tinywheel==1.0.0"]
`,
		});
		const shim = await countingShim();
		expect((await run(sha, { uvBin: shim.bin })).status).toBe("ready");
		expect(await shim.calls()).toContain(
			"pip compile --no-build --no-sources pyproject.toml -o requirements.txt",
		);
	});
});

describe("ensurePythonEnv retry bounds and cleanup", () => {
	const lockSha = async () =>
		publish(await lockProject({ "pyproject.toml": project("app") }));

	const loggedShim = async (name: string, body: string) => {
		const log = join(home, `${name}.log`);
		await writeFile(log, "");
		const bin = await writeShim(
			name,
			`echo "$*" >> '${log}'\nif [ "$1" = sync ]; then\n${body}\nfi\nexec '${realUv}' "$@"`,
		);
		return {
			bin,
			syncs: async () =>
				(await readFile(log, "utf8"))
					.split("\n")
					.filter((l) => l.startsWith("sync ")),
		};
	};

	it("a shim that always prints the conflict message ends after two syncs with a bounded reason", async () => {
		const sha = await lockSha();
		const shim = await loggedShim(
			"uv-always-conflict",
			`echo '${CONFLICT_MESSAGE}' >&2; exit 2`,
		);
		const result = await run(sha, { uvBin: shim.bin });
		expect(result.status).toBe("skipped");
		expect(result.reason).toMatch(/^uv-sync-failed: error: Extras/);
		expect(await shim.syncs()).toHaveLength(2);
		await expectNoStagingLeaks();
	});

	it("the same missing wheel reported again after skipping it ends after two syncs as no-wheel", async () => {
		const sha = await lockSha();
		const template = join(home, "same-wheel.txt");
		await writeFile(template, `${NO_WHEEL_MESSAGE("p1")}\n`);
		const shim = await loggedShim(
			"uv-same-wheel",
			`cat '${template}' >&2; exit 2`,
		);
		expect(await run(sha, { uvBin: shim.bin })).toMatchObject({
			status: "skipped",
			reason: "no-wheel",
		});
		expect(await shim.syncs()).toHaveLength(2);
		await expectNoStagingLeaks();
	});

	it("a corrupt uv.lock gives a bounded uv-sync-failed reason", async () => {
		const sha = await publish({
			"pyproject.toml": project("app"),
			"uv.lock": "this is [[ not toml",
		});
		const result = await run(sha);
		expect(result.status).toBe("skipped");
		expect(result.reason).toMatch(/^uv-sync-failed: /);
		expect((result.reason as string).length).toBeLessThanOrEqual(230);
		await expectNoStagingLeaks();
	});

	it("checks out .python-version beside a nested uv.lock", async () => {
		const sub = await lockProject({ "pyproject.toml": project("sub") });
		const sha = await publish({
			"svc/pyproject.toml": sub["pyproject.toml"] as string,
			"svc/uv.lock": sub["uv.lock"] as string,
			"svc/.python-version": "3.9-nested-marker\n",
		});
		const seen = join(home, "python-version-seen.txt");
		const shim = await writeShim(
			"uv-peek",
			`if [ "$1" = sync ]; then cat "$3/.python-version" > '${seen}'; mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"; touch "$UV_PROJECT_ENVIRONMENT/bin/python"; exit 0; fi\nexec '${realUv}' "$@"`,
		);
		const result = await run(sha, {
			uvBin: shim,
			changedPaths: ["svc/a.py"],
		});
		expect(result).toMatchObject({ status: "ready", pyroot: "svc" });
		expect((await readFile(seen, "utf8")).trim()).toBe("3.9-nested-marker");
	});

	it("keeps uv and requirements keys stable across dates, with TZ set to a far offset", async () => {
		const previous = process.env.TZ;
		process.env.TZ = "Pacific/Kiritimati";
		try {
			const links = await scratch("wheels");
			await buildDist("wheel", "tinywheel", links);
			useLocalIndex(links);
			const sha = await publish({ "requirements.txt": "tinywheel==1.0.0\n" });
			const a = await run(sha, {
				now: () => new Date("2026-12-01T23:59:59Z"),
			});
			const b = await run(sha, {
				now: () => new Date("2026-12-02T00:00:00Z"),
				runId: "run2",
			});
			expect(a.status).toBe("ready");
			expect(b).toMatchObject({ envDir: a.envDir, hit: true });
		} finally {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});

	it("keeps the compile date boundary in UTC regardless of TZ", async () => {
		const previous = process.env.TZ;
		process.env.TZ = "Pacific/Kiritimati";
		try {
			const links = await scratch("wheels");
			await buildDist("wheel", "tinywheel", links);
			useLocalIndex(links);
			const sha = await publish({
				"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["tinywheel==1.0.0"]
`,
			});
			const a = await run(sha, {
				now: () => new Date("2026-12-01T23:59:59Z"),
			});
			const sameUtcDay = await run(sha, {
				now: () => new Date("2026-12-01T00:00:00Z"),
				runId: "run2",
			});
			const next = await run(sha, {
				now: () => new Date("2026-12-02T00:00:00Z"),
				runId: "run3",
			});
			expect(sameUtcDay.envDir).toBe(a.envDir);
			expect(next.envDir).not.toBe(a.envDir);
		} finally {
			if (previous === undefined) delete process.env.TZ;
			else process.env.TZ = previous;
		}
	});
});

describe("ensurePythonEnv --no-build on the pip paths", () => {
	let links: string;

	beforeEach(async () => {
		links = await scratch("sdists");
		await buildDist("sdist", "sdistonly", links);
		useLocalIndex(links);
	});

	it("refuses an sdist-only requirement on the requirements path", async () => {
		const sha = await publish({ "requirements.txt": "sdistonly==1.0.0\n" });
		const result = await run(sha);
		expect(result).toMatchObject({ status: "skipped", envDir: null });
		expect(result.reason).toMatch(/^requirements-install-failed: /);
		await expectNoStagingLeaks();
	});

	it("refuses an sdist-only dependency on the compile path without building it", async () => {
		const sha = await publish({
			"pyproject.toml": `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["sdistonly==1.0.0"]
`,
		});
		const result = await run(sha);
		expect(result.status).toBe("skipped");
		expect(result.reason).toMatch(
			/^(compile-failed|requirements-install-failed): /,
		);
		await expectNoStagingLeaks();
	});
});

describe("ensurePythonEnv lock and cleanup reporting", () => {
	it("the default env lock timeout exceeds seven sequential 10 minute uv runs", () => {
		expect(ENV_LOCK_TIMEOUT_MS).toBeGreaterThan(7 * 10 * 60 * 1000);
	});

	it("returns a lock-timeout skip when another holder keeps the env lock", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const first = await run(sha);
		const key = basename(first.envDir as string);
		const result = await withLock(ctx.layout.lockDir, `pyenv-7-${key}`, () =>
			run(sha, { runId: "run2", lockTimeoutMs: 200 }),
		);
		expect(result.status).toBe("skipped");
		expect(result.reason).toMatch(/^lock-timeout: /);
	});

	it("reports stage-cleanup-failed on that build only and never persists it", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const locked = join(ctx.layout.tmpDir, "pyenv-run1", "locked");
		const shim = await writeShim(
			"uv-undeletable-stage",
			`if [ "$1" = sync ]; then
mkdir -p "$3/locked/inner"
chmod 000 "$3/locked"
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
touch "$UV_PROJECT_ENVIRONMENT/bin/python"
exit 0
fi
exec '${realUv}' "$@"`,
		);
		try {
			const built = await run(sha, { uvBin: shim });
			expect(built.status).toBe("ready");
			expect(built.degraded).toEqual([
				expect.stringMatching(/^stage-cleanup-failed: /),
			]);
			expect(await exists(join(built.envDir as string, ".degraded"))).toBe(
				false,
			);
			const hit = await run(sha, { uvBin: shim, runId: "run2" });
			expect(hit).toMatchObject({ hit: true, degraded: [] });
		} finally {
			await chmod(locked, 0o700).catch(() => {});
		}
	});
});

describe("ensurePythonEnv filesystem failures", () => {
	const lockSha = async () =>
		publish(await lockProject({ "pyproject.toml": project("app") }));

	it("maps an fs error to an fs-failed skip instead of throwing", async () => {
		const sha = await lockSha();
		await writeFile(join(ctx.layout.root, "py-envs"), "not a directory");
		const result = await run(sha);
		expect(result).toMatchObject({ status: "skipped", envDir: null });
		expect(result.reason).toMatch(/^fs-failed: E[A-Z]+ /);
	});

	it("treats a corrupt .degraded as degraded-unreadable and still returns the ready env", async () => {
		const sha = await lockSha();
		const built = await run(sha);
		await writeFile(join(built.envDir as string, ".degraded"), "{not json");
		const hit = await run(sha, { runId: "run2" });
		expect(hit).toMatchObject({
			status: "ready",
			hit: true,
			degraded: ["degraded-unreadable"],
		});
		await writeFile(join(built.envDir as string, ".degraded"), '{"a":1}');
		expect((await run(sha, { runId: "run3" })).degraded).toEqual([
			"degraded-unreadable",
		]);
	});
});

describe("ensurePythonEnv envkey covers every checked-out pyproject.toml", () => {
	it("changes the env when a workspace member's pyproject.toml changes", async () => {
		const files = await lockProject({
			"pyproject.toml": `${project("root")}
[tool.uv.workspace]
members = ["m1"]
`,
			"m1/pyproject.toml": project("m1"),
		});
		const a = await run(await publish(files));
		const same = await run(await publish({ "README.md": "unrelated" }), {
			runId: "run2",
		});
		expect(same).toMatchObject({ envDir: a.envDir, hit: true });
		const changed = await run(
			await publish({ "m1/pyproject.toml": `${project("m1")}# edited\n` }),
			{ runId: "run3" },
		);
		expect(changed.status).toBe("ready");
		expect(changed.envDir).not.toBe(a.envDir);
	});

	it("includes ancestor pyproject.toml files of a nested root", async () => {
		const sub = await lockProject({ "pyproject.toml": project("sub") });
		const nested = {
			"svc/pyproject.toml": sub["pyproject.toml"] as string,
			"svc/uv.lock": sub["uv.lock"] as string,
		};
		const a = await run(
			await publish({ ...nested, "pyproject.toml": project("top") }),
			{ changedPaths: ["svc/x.py"] },
		);
		const b = await run(
			await publish({ "pyproject.toml": `${project("top")}# edited\n` }),
			{ changedPaths: ["svc/x.py"], runId: "run2" },
		);
		expect(b.envDir).not.toBe(a.envDir);
	});
});

describe("ensurePythonEnv workspace member dependencies", () => {
	it("installs a member-only third-party dependency of a workspace", async () => {
		const links = await scratch("wheels");
		await buildDist("wheel", "tinywheel", links);
		const files = await lockProject(
			{
				"pyproject.toml": `${project("root")}
[tool.uv.workspace]
members = ["m1"]
`,
				"m1/pyproject.toml": `[project]
name = "m1"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["tinywheel==1.0.0"]
`,
			},
			["--no-index", "--find-links", links],
		);
		useLocalIndex(links);
		const result = await run(await publish(files));
		expect(result.status).toBe("ready");
		await runTool(
			join(result.envDir as string, "bin", "python"),
			["-c", "import tinywheel"],
			{ env: { PATH: toolPath } },
		);
	});
});

describe("ensurePythonEnv compile path dependency rules", () => {
	const compileProject = (extra: string) => `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
${extra}
`;

	it.each([
		['dependencies = ["pkg @ git+https://example.invalid/y.git"]'],
		['dependencies = ["pkg @ file:///x/pkg"]'],
		['dependencies = ["pkg @ /abs/pkg"]'],
		['dependencies = ["pkg @ ../rel/pkg"]'],
		[
			'dependencies = []\n[project.optional-dependencies]\nextra = ["pkg @ git+https://example.invalid/y.git"]',
		],
		['dependencies = []\n[dependency-groups]\ndev = ["pkg @ file:///x/pkg"]'],
	])("skips %j as compile-vcs-or-path before running uv", async (extra) => {
		const sha = await publish({ "pyproject.toml": compileProject(extra) });
		const shim = await countingShim();
		expect(await run(sha, { uvBin: shim.bin })).toMatchObject({
			status: "skipped",
			envDir: null,
			reason: "compile-vcs-or-path",
		});
		expect((await shim.calls()).filter((c) => c.startsWith("pip "))).toEqual(
			[],
		);
	});

	it("still accepts an https direct reference", async () => {
		const sha = await publish({
			"pyproject.toml": compileProject(
				'dependencies = ["pkg @ https://example.invalid/pkg-1.0-py3-none-any.whl"]',
			),
		});
		const shim = await countingShim();
		const result = await run(sha, { uvBin: shim.bin });
		expect(result.reason).not.toBe("compile-vcs-or-path");
		expect((await shim.calls()).some((c) => c.startsWith("pip compile"))).toBe(
			true,
		);
	});
});

const compilePyproject = `[project]
name = "app"
version = "0.1.0"
requires-python = ">=3.9"
dependencies = ["tinywheel==1.0.0"]
`;

describe("ensurePythonEnv .python-version on the pip paths", () => {
	beforeEach(async () => {
		const links = await scratch("wheels");
		await buildDist("wheel", "tinywheel", links);
		useLocalIndex(links);
	});

	it("hashes a root .python-version into the requirements key", async () => {
		const a = await run(
			await publish({
				"requirements.txt": "tinywheel==1.0.0\n",
				".python-version": "3",
			}),
		);
		const b = await run(
			await publish({
				"requirements.txt": "tinywheel==1.0.0\n",
				".python-version": "3\n",
			}),
			{ runId: "run2" },
		);
		expect(a.status).toBe("ready");
		expect(b.status).toBe("ready");
		expect(b.envDir).not.toBe(a.envDir);
	});

	it("builds the requirements env with the pinned interpreter, so an unsatisfiable pin skips", async () => {
		const sha = await publish({
			"requirements.txt": "tinywheel==1.0.0\n",
			".python-version": "3.99\n",
		});
		const result = await run(sha);
		expect(result.status).toBe("skipped");
		expect(result.reason).toMatch(/^uv-failed: /);
	});

	it("rejects a .python-version that names a path instead of a version", async () => {
		const sha = await publish({
			"requirements.txt": "tinywheel==1.0.0\n",
			".python-version": "/usr/bin/python3\n",
		});
		const shim = await countingShim();
		expect(await run(sha, { uvBin: shim.bin })).toMatchObject({
			status: "skipped",
			reason: "unsupported-python-version",
		});
		expect(await shim.calls()).toEqual([]);
		await expectNoStagingLeaks();
	});

	it("rejects a path-like pin before any uv call on the compile path too", async () => {
		const sha = await publish({
			"pyproject.toml": compilePyproject,
			".python-version": "/usr/bin/python3\n",
		});
		const shim = await countingShim();
		expect(await run(sha, { uvBin: shim.bin })).toMatchObject({
			status: "skipped",
			reason: "unsupported-python-version",
		});
		expect(await shim.calls()).toEqual([]);
	});

	it("honors the pin on the compile path and hashes it into the key", async () => {
		const a = await run(
			await publish({
				"pyproject.toml": compilePyproject,
				".python-version": "3",
			}),
		);
		const b = await run(
			await publish({
				"pyproject.toml": compilePyproject,
				".python-version": "3\n",
			}),
			{ runId: "run2" },
		);
		expect(a.status).toBe("ready");
		expect(b.status).toBe("ready");
		expect(b.envDir).not.toBe(a.envDir);
		const pinned = await run(
			await publish({
				"pyproject.toml": compilePyproject,
				".python-version": "3.99\n",
			}),
			{ runId: "run3" },
		);
		expect(pinned.status).toBe("skipped");
		expect(pinned.reason).toMatch(/^uv-failed: /);
	});
});
