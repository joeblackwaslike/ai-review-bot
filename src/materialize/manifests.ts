import { posix } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { runGit } from "./git.js";

const IGNORED_SEGMENTS = new Set(["node_modules", "vendor", "third_party"]);
const SYMLINK_MODE = "120000";
const GITLINK_MODE = "160000";
const MAX_NODE_ROOTS = 4;
const REQUIREMENTS_RE = /^requirements(?:-[^/]+)?\.txt$/;

/** Python dependency source chosen for a run (spec section 10a). */
export interface PythonSelection {
	format: "uv" | "requirements" | "compile";
	pyroot: string;
	files: string[];
}

/** One Node install root, or a root that is reported but skipped. */
export interface NodeRoot {
	dir: string;
	kind: "pnpm" | "npm" | "yarn1";
	skipped: null | "yarn-berry" | "bun";
}

/**
 * Lists every regular file path in the tree at `sha` from the object store,
 * skipping symlinks, gitlinks and any path with a `node_modules`, `vendor` or
 * `third_party` segment. It takes no cache lock: `ls-tree` reads only tree
 * objects, which a blobless cache always holds, so it never triggers a
 * promisor fetch that could race a writer.
 */
export async function listTree(
	ctx: CacheContext,
	sha: string,
): Promise<string[]> {
	assertSha("sha", sha);
	const { stdout } = await runGit(["ls-tree", "-r", "-z", sha], {
		gitDir: ctx.layout.cacheDir(ctx.repoId),
		env: ctx.env,
	});
	const paths: string[] = [];
	for (const entry of stdout.toString("utf8").split("\0")) {
		const tab = entry.indexOf("\t");
		if (tab === -1) continue;
		const mode = entry.slice(0, entry.indexOf(" "));
		const path = entry.slice(tab + 1);
		if (mode === SYMLINK_MODE || mode === GITLINK_MODE) continue;
		if (path.split("/").some((s) => IGNORED_SEGMENTS.has(s))) continue;
		paths.push(path);
	}
	return paths;
}

const dirOf = (path: string) => posix.dirname(path);

/** True when `path` contains a control character (below U+0020). */
export function hasControlCharacter(path: string): boolean {
	for (const ch of path) {
		if ((ch.codePointAt(0) ?? 0) < 0x20) return true;
	}
	return false;
}
const depth = (dir: string) => (dir === "." ? 0 : dir.split("/").length);

function changedUnder(dir: string, changed: string[]): number {
	if (dir === ".") return changed.length;
	const prefix = `${dir}/`;
	return changed.filter((p) => p.startsWith(prefix)).length;
}

function byChangedThenShallow(
	changed: string[],
): (a: string, b: string) => number {
	return (a, b) =>
		changedUnder(b, changed) - changedUnder(a, changed) ||
		depth(a) - depth(b) ||
		(a < b ? -1 : a > b ? 1 : 0);
}

/**
 * Chooses the Python dependency source: the root `uv.lock`, else the
 * `uv.lock` whose directory holds the most changed files (tie: shallowest),
 * else at the repo root `requirements*.txt`, else `pyproject.toml` as the
 * compile path when the caller confirms a static `[project].dependencies`.
 */
export function selectPython(
	tree: string[],
	changed: string[],
	opts: { staticDependencies?: boolean } = {},
): PythonSelection | null {
	const lockDirs = tree
		.filter((p) => posix.basename(p) === "uv.lock")
		.map(dirOf)
		.filter((dir) => !hasControlCharacter(dir));
	const [pyroot] = lockDirs.sort(byChangedThenShallow(changed));
	if (pyroot !== undefined) {
		return {
			format: "uv",
			pyroot,
			files: [pyroot === "." ? "uv.lock" : `${pyroot}/uv.lock`],
		};
	}
	const requirements = tree.filter((p) => REQUIREMENTS_RE.test(p)).sort();
	if (requirements.length > 0) {
		return { format: "requirements", pyroot: ".", files: requirements };
	}
	if (opts.staticDependencies && tree.includes("pyproject.toml")) {
		return { format: "compile", pyroot: ".", files: ["pyproject.toml"] };
	}
	return null;
}

const LOCKFILES = new Map<string, NodeRoot["kind"] | "bun">([
	["pnpm-lock.yaml", "pnpm"],
	["package-lock.json", "npm"],
	["yarn.lock", "yarn1"],
	["bun.lock", "bun"],
	["bun.lockb", "bun"],
]);
const KIND_RANK = ["pnpm", "npm", "yarn1", "bun"] as const;

const inDir = (dir: string, p: string) => (dir === "." ? p : `${dir}/${p}`);

/**
 * Finds Node install roots from lockfiles in `tree`. Roots nested under a root
 * with `pnpm-workspace.yaml` are dropped, Yarn Berry (`.yarnrc.yml` beside
 * `yarn.lock`) and bun roots are returned with `skipped` set, and at most 4
 * installable roots are kept, preferring the most changed files. A bun
 * root reports `kind: "npm"` since `NodeRoot` has no bun kind.
 */
export async function selectNodeRoots(
	tree: string[],
	changed: string[],
	hasFile: (path: string) => Promise<boolean>,
): Promise<NodeRoot[]> {
	const kindsByDir = new Map<string, Set<string>>();
	for (const path of tree) {
		const kind = LOCKFILES.get(posix.basename(path));
		if (kind === undefined) continue;
		const dir = dirOf(path);
		kindsByDir.set(dir, (kindsByDir.get(dir) ?? new Set()).add(kind));
	}
	const dirs = [...kindsByDir.keys()];

	const workspaceRoots: string[] = [];
	for (const dir of dirs) {
		if (await hasFile(inDir(dir, "pnpm-workspace.yaml")))
			workspaceRoots.push(dir);
	}
	const nested = (dir: string) =>
		workspaceRoots.some(
			(ws) => ws !== dir && (ws === "." || dir.startsWith(`${ws}/`)),
		);

	const roots: NodeRoot[] = [];
	for (const dir of dirs
		.filter((d) => !nested(d))
		.sort(byChangedThenShallow(changed))) {
		const kinds = kindsByDir.get(dir);
		const kind = KIND_RANK.find((k) => kinds?.has(k));
		if (kind === undefined) continue;
		if (kind === "bun") {
			roots.push({ dir, kind: "npm", skipped: "bun" });
		} else if (kind === "yarn1" && (await hasFile(inDir(dir, ".yarnrc.yml")))) {
			roots.push({ dir, kind, skipped: "yarn-berry" });
		} else {
			roots.push({ dir, kind, skipped: null });
		}
	}
	let installable = 0;
	return roots.filter((r) => {
		if (r.skipped !== null) return true;
		installable += 1;
		return installable <= MAX_NODE_ROOTS;
	});
}
