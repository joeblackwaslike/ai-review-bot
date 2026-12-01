import { mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type CacheContext, ensureCache } from "./cache.js";
import { buildEnv } from "./env.js";
import { runGit } from "./git.js";
import { listTree, selectNodeRoots, selectPython } from "./manifests.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";

describe("listTree", () => {
	let origin: Origin;
	let home: string;
	let ctx: CacheContext;

	beforeEach(async () => {
		origin = await makeOrigin();
		home = await mkdtemp(join(tmpdir(), "manifests-root-"));
		const layout = layoutFor(join(home, "root"));
		ctx = {
			layout,
			env: buildEnv({
				home,
				root: layout.root,
				extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
			}),
			repoId: 7,
			url: origin.url,
			defaultBranch: "main",
		};
	});

	afterEach(async () => {
		await origin.cleanup();
		await rm(home, { recursive: true, force: true });
	});

	it("lists paths at a sha and drops node_modules, vendor and third_party segments", async () => {
		const sha = await origin.commit(
			{
				"uv.lock": "x",
				"a/package-lock.json": "x",
				"node_modules/x/uv.lock": "x",
				"a/node_modules/y/package-lock.json": "x",
				"vendor/z/uv.lock": "x",
				"b/third_party/q/yarn.lock": "x",
			},
			"init",
		);
		await ensureCache(ctx);
		expect((await listTree(ctx, sha)).sort()).toEqual([
			"a/package-lock.json",
			"uv.lock",
		]);
	});

	it("round-trips paths with spaces, newlines and a leading dash", async () => {
		const names = ["with space/uv.lock", "new\nline/uv.lock", "-dash/uv.lock"];
		const sha = await origin.commit(
			Object.fromEntries(names.map((n) => [n, "x"])),
			"init",
		);
		await ensureCache(ctx);
		expect((await listTree(ctx, sha)).sort()).toEqual([...names].sort());
	});

	it("omits symlinks and gitlinks so they can never be selected as manifests", async () => {
		await symlink("real.lock", join(origin.dir, "uv.lock"));
		await symlink("real.txt", join(origin.dir, "requirements.txt"));
		const sha = await origin.commit(
			{ "real.lock": "x", "real.txt": "x" },
			"init",
		);
		const gitlinkSha = "1".repeat(40);
		await runGit(
			[
				"update-index",
				"--add",
				"--cacheinfo",
				`160000,${gitlinkSha},sub/uv.lock`,
			],
			{ cwd: origin.dir, env: origin.env },
		);
		await runGit(["commit", "-q", "-m", "gitlink"], {
			cwd: origin.dir,
			env: origin.env,
		});
		const head = (
			await runGit(["rev-parse", "HEAD"], { cwd: origin.dir, env: origin.env })
		).stdout
			.toString("utf8")
			.trim();
		await ensureCache(ctx);
		expect((await listTree(ctx, sha)).sort()).toEqual([
			"real.lock",
			"real.txt",
		]);
		expect((await listTree(ctx, head)).sort()).toEqual([
			"real.lock",
			"real.txt",
		]);
	});

	it("rejects a sha that is not 40 or 64 hex chars before running git", async () => {
		await expect(listTree(ctx, "--output=/tmp/x")).rejects.toThrow(
			/invalid sha/,
		);
	});
});

describe("selectPython", () => {
	it("uses the root uv.lock even when changes are elsewhere", () => {
		const tree = ["uv.lock", "svc/uv.lock", "svc/a.py"];
		expect(selectPython(tree, ["svc/a.py"])).toEqual({
			format: "uv",
			pyroot: ".",
			files: ["uv.lock"],
		});
	});

	it("picks the nested uv.lock whose directory has the most changed files", () => {
		const tree = ["a/uv.lock", "b/uv.lock"];
		const changed = ["a/x.py", "b/x.py", "b/y.py", "b/sub/z.py"];
		expect(selectPython(tree, changed)).toMatchObject({
			format: "uv",
			pyroot: "b",
			files: ["b/uv.lock"],
		});
	});

	it("breaks ties by the shallowest path", () => {
		const tree = ["deep/er/uv.lock", "top/uv.lock"];
		const changed = ["deep/er/a.py", "top/a.py"];
		expect(selectPython(tree, changed)?.pyroot).toBe("top");
	});

	it("does not treat a sibling directory with a shared name prefix as inside", () => {
		const tree = ["a/uv.lock", "ab/uv.lock"];
		expect(selectPython(tree, ["ab/x.py", "ab/y.py"])?.pyroot).toBe("ab");
		expect(selectPython(tree, ["a/x.py"])?.pyroot).toBe("a");
	});

	it("falls back to requirements files at the repo root only", () => {
		const tree = [
			"requirements.txt",
			"requirements-dev.txt",
			"requirementsx.txt",
			"sub/requirements.txt",
		];
		expect(selectPython(tree, [])).toEqual({
			format: "requirements",
			pyroot: ".",
			files: ["requirements-dev.txt", "requirements.txt"],
		});
	});

	it("ignores requirements files that are not at the root", () => {
		expect(selectPython(["sub/requirements.txt"], [])).toBeNull();
	});

	it("uses pyproject.toml as the compile path only when static dependencies are confirmed", () => {
		const tree = ["pyproject.toml"];
		expect(selectPython(tree, [])).toBeNull();
		expect(selectPython(tree, [], { staticDependencies: true })).toEqual({
			format: "compile",
			pyroot: ".",
			files: ["pyproject.toml"],
		});
	});

	it("prefers requirements over compile and uv over both", () => {
		const tree = ["requirements.txt", "pyproject.toml", "app/uv.lock"];
		expect(selectPython(tree, [], { staticDependencies: true })?.format).toBe(
			"uv",
		);
		expect(
			selectPython(["requirements.txt", "pyproject.toml"], [], {
				staticDependencies: true,
			})?.format,
		).toBe("requirements");
	});

	it("returns null when there is nothing to install", () => {
		expect(selectPython(["README.md", "src/a.py"], [])).toBeNull();
	});

	it("selects lockfiles whose directories contain spaces and ignores control characters in the directory", () => {
		const tree = [
			"my dir/uv.lock",
			"new\nline/uv.lock",
			"cr\rdir/uv.lock",
			"tab\tdir/uv.lock",
		];
		expect(selectPython(tree, ["new\nline/a.py"])).toMatchObject({
			pyroot: "my dir",
			files: ["my dir/uv.lock"],
		});
		expect(selectPython(tree.slice(1), [])).toBeNull();
	});
});

describe("selectNodeRoots", () => {
	const has = (present: string[]) => async (p: string) => present.includes(p);

	it("maps lockfile names to kinds", async () => {
		const tree = ["p/pnpm-lock.yaml", "n/package-lock.json", "y/yarn.lock"];
		const roots = await selectNodeRoots(tree, [], has([]));
		expect(roots).toEqual(
			expect.arrayContaining([
				{ dir: "p", kind: "pnpm", skipped: null },
				{ dir: "n", kind: "npm", skipped: null },
				{ dir: "y", kind: "yarn1", skipped: null },
			]),
		);
		expect(roots).toHaveLength(3);
	});

	it("uses '.' for the repo root", async () => {
		const roots = await selectNodeRoots(["pnpm-lock.yaml"], [], has([]));
		expect(roots).toEqual([{ dir: ".", kind: "pnpm", skipped: null }]);
	});

	it("reports a yarn.lock next to .yarnrc.yml as Berry and skipped", async () => {
		const roots = await selectNodeRoots(
			["web/yarn.lock"],
			[],
			has(["web/.yarnrc.yml"]),
		);
		expect(roots).toEqual([
			{ dir: "web", kind: "yarn1", skipped: "yarn-berry" },
		]);
	});

	it("reports bun.lock and bun.lockb roots as skipped", async () => {
		const roots = await selectNodeRoots(
			["a/bun.lock", "b/bun.lockb"],
			[],
			has([]),
		);
		expect(roots.map((r) => [r.dir, r.skipped])).toEqual([
			["a", "bun"],
			["b", "bun"],
		]);
	});

	it("does not mark a directory bun when a real lockfile is also present", async () => {
		const roots = await selectNodeRoots(
			["a/bun.lockb", "a/pnpm-lock.yaml"],
			[],
			has([]),
		);
		expect(roots).toEqual([{ dir: "a", kind: "pnpm", skipped: null }]);
	});

	it("prefers pnpm over npm over yarn within one directory", async () => {
		const roots = await selectNodeRoots(
			[
				"a/yarn.lock",
				"a/package-lock.json",
				"b/yarn.lock",
				"b/package-lock.json",
				"b/pnpm-lock.yaml",
			],
			[],
			has([]),
		);
		expect(roots.find((r) => r.dir === "a")?.kind).toBe("npm");
		expect(roots.find((r) => r.dir === "b")?.kind).toBe("pnpm");
	});

	it("caps installable roots at 4, preferring the most changed files", async () => {
		const dirs = ["a", "b", "c", "d", "e"];
		const tree = dirs.map((d) => `${d}/package-lock.json`);
		const changed = [
			"a/1",
			"b/1",
			"b/2",
			"c/1",
			"c/2",
			"c/3",
			"d/1",
			"d/2",
			"d/3",
			"d/4",
			"e/1",
			"e/2",
			"e/3",
			"e/4",
			"e/5",
		];
		const roots = await selectNodeRoots(tree, changed, has([]));
		expect(roots.map((r) => r.dir)).toEqual(["e", "d", "c", "b"]);
	});

	it("skips a root nested under a pnpm-workspace root", async () => {
		const tree = [
			"ws/pnpm-lock.yaml",
			"ws/packages/app/package-lock.json",
			"other/package-lock.json",
		];
		const roots = await selectNodeRoots(
			tree,
			[],
			has(["ws/pnpm-workspace.yaml"]),
		);
		expect(roots.map((r) => r.dir).sort()).toEqual(["other", "ws"]);
	});

	it("drops every other root under a workspace at the repo root", async () => {
		const tree = ["pnpm-lock.yaml", "app/package-lock.json"];
		const roots = await selectNodeRoots(tree, [], has(["pnpm-workspace.yaml"]));
		expect(roots.map((r) => r.dir)).toEqual(["."]);
	});

	it("does not treat a name-prefix sibling as nested", async () => {
		const tree = ["ws/pnpm-lock.yaml", "ws2/package-lock.json"];
		const roots = await selectNodeRoots(
			tree,
			[],
			has(["ws/pnpm-workspace.yaml"]),
		);
		expect(roots.map((r) => r.dir).sort()).toEqual(["ws", "ws2"]);
	});

	it("handles directories with spaces, newlines and a leading dash", async () => {
		const tree = [
			"my dir/pnpm-lock.yaml",
			"a\nb/package-lock.json",
			"-x/yarn.lock",
		];
		const roots = await selectNodeRoots(tree, [], has(["-x/.yarnrc.yml"]));
		expect(roots.map((r) => [r.dir, r.kind, r.skipped]).sort()).toEqual([
			["-x", "yarn1", "yarn-berry"],
			["a\nb", "npm", null],
			["my dir", "pnpm", null],
		]);
	});

	it("ignores files named after Object.prototype members", async () => {
		const tree = ["constructor", "toString", "__proto__", "a/pnpm-lock.yaml"];
		const roots = await selectNodeRoots(tree, [], has([]));
		expect(roots).toEqual([{ dir: "a", kind: "pnpm", skipped: null }]);
	});

	it("returns an empty list when there are no lockfiles", async () => {
		expect(await selectNodeRoots(["package.json"], [], has([]))).toEqual([]);
	});
});
