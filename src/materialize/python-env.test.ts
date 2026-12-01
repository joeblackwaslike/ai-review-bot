import { accessSync, constants } from "node:fs";
import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	utimes,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CacheContext, ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { layoutFor } from "./paths.js";
import { ensurePythonEnv, pythonToolEnv } from "./python-env.js";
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

beforeEach(async () => {
	await setup();
	const { stdout } = await runTool(realUv, ["--version"], { env: ctx.env });
	uvVersion = stdout.trim().split(/\s+/)[1] ?? "";
	await runTool(realUv, ["python", "find"], { env: ctx.env }).catch(() => {
		throw new Error(
			"python-env tests need a Python interpreter uv can find on PATH; none was found",
		);
	});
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
		expect(syncCalls(await shim.calls())[0]).toContain("--frozen");
		expect(syncCalls(await shim.calls())[0]).toContain("--no-install-local");
		expect(syncCalls(await shim.calls())[0]).toContain("--no-build");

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
		expect(await readdir(ctx.layout.tmpDir).catch(() => [])).toEqual([]);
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

	it("frozen sync still succeeds when the repo's pyproject sets tool.uv index-url to an unreachable host and a path source, with UV_NO_CONFIG=1 (spec Verify 2: yes)", async () => {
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

	it("a failing uv sync leaves no .ready, reports a skip, and the next call rebuilds from scratch", async () => {
		const sha = await publish(
			await lockProject({ "pyproject.toml": project("app") }),
		);
		const flag = join(home, "fail");
		await writeFile(flag, "");
		const shim = await writeShim(
			"uv-crash",
			`if [ "$1" = sync ] && [ -e '${flag}' ]; then
mkdir -p "$UV_PROJECT_ENVIRONMENT/bin"
echo partial > "$UV_PROJECT_ENVIRONMENT/partial.txt"
echo "error: boom" >&2
exit 1
fi
exec '${realUv}' "$@"`,
		);
		const failed = await run(sha, { uvBin: shim });
		expect(failed.status).toBe("skipped");
		expect(failed.envDir).toBeNull();
		expect(failed.reason).toMatch(/^uv-sync-failed/);
		const envRoot = ctx.layout.pyEnvsRoot(7);
		const [key] = await readdir(envRoot).catch(() => [] as string[]);
		expect(
			key === undefined || !(await exists(join(envRoot, key, ".ready"))),
		).toBe(true);

		await rm(flag);
		const killedDir = join(envRoot, key ?? "0000000000000000");
		await mkdir(killedDir, { recursive: true });
		await writeFile(join(killedDir, "stale.txt"), "left by a killed process");
		const rebuilt = await run(sha, { uvBin: shim, runId: "run2" });
		expect(rebuilt).toMatchObject({ status: "ready", hit: false });
		expect(await exists(join(rebuilt.envDir as string, ".ready"))).toBe(true);
		expect(await exists(join(rebuilt.envDir as string, "stale.txt"))).toBe(
			false,
		);
		expect(await exists(join(rebuilt.envDir as string, "partial.txt"))).toBe(
			false,
		);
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

	it("retries once without --all-extras when it conflicts with tool.uv.conflicts", async () => {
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
		expect(syncs).toHaveLength(2);
		expect(syncs[0]).toContain("--all-extras");
		expect(syncs[1]).not.toContain("--all-extras");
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
		const sha = await publish({
			"requirements.txt": `--no-index\n--find-links ${links}\ntinywheel==1.0.0\n`,
		});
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
		const sha = await publish({
			"requirements.txt": "-r requirements-dev.txt\n",
			"requirements-dev.txt": `--no-index\n--find-links ${links}\ntinywheel==1.0.0\n`,
		});
		const result = await run(sha);
		expect(result.status).toBe("ready");
	});

	it("reports a failing install as a skip and leaves no env behind", async () => {
		const sha = await publish({
			"requirements.txt": "--no-index\nnot-a-real-package-xyz==1.0\n",
		});
		const result = await run(sha);
		expect(result).toMatchObject({
			status: "skipped",
			envDir: null,
			reason: "requirements-install-failed",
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
			reason: "compile-failed",
		});
	});
});

describe("pythonToolEnv", () => {
	it("puts the venv first on PATH and sets VIRTUAL_ENV when an env exists", () => {
		expect(
			pythonToolEnv(
				{ HOME: "/h", PATH: "/old" },
				"/e/abc",
				"/img/bin:/usr/bin",
			),
		).toEqual({
			HOME: "/h",
			VIRTUAL_ENV: "/e/abc",
			PATH: "/e/abc/bin:/img/bin:/usr/bin",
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
