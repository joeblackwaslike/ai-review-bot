import { posix } from "node:path";
import { assertSha, type CacheContext } from "./cache.js";
import { runGit } from "./git.js";

const IGNORED_SEGMENTS = new Set(["node_modules", "vendor", "third_party"]);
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
 * Lists every file path in the tree at `sha` from the object store, skipping
 * any path with a `node_modules`, `vendor` or `third_party` segment.
 */
export async function listTree(
	ctx: CacheContext,
	sha: string,
): Promise<string[]> {
	assertSha("sha", sha);
	const { stdout } = await runGit(["ls-tree", "-r", "-z", "--name-only", sha], {
		gitDir: ctx.layout.cacheDir(ctx.repoId),
		env: ctx.env,
	});
	return stdout
		.toString("utf8")
		.split("\0")
		.filter(
			(p) => p !== "" && !p.split("/").some((s) => IGNORED_SEGMENTS.has(s)),
		);
}

const dirOf = (path: string) => posix.dirname(path);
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
		.map(dirOf);
	if (lockDirs.length > 0) {
		const pyroot = lockDirs.sort(byChangedThenShallow(changed))[0] as string;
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

const LOCKFILES: Record<string, NodeRoot["kind"] | "bun"> = {
	"pnpm-lock.yaml": "pnpm",
	"package-lock.json": "npm",
	"yarn.lock": "yarn1",
	"bun.lock": "bun",
	"bun.lockb": "bun",
};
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
		const kind = LOCKFILES[posix.basename(path)];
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
		const kinds = kindsByDir.get(dir) as Set<string>;
		const kind = KIND_RANK.find((k) =>
			kinds.has(k),
		) as (typeof KIND_RANK)[number];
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
