import { createHash } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isErrno } from "./lock.js";
import type { NodeRoot } from "./manifests.js";
import type { Layout } from "./paths.js";
import { runTool, ToolError } from "./run-tool.js";
import { TOOL_VERSIONS } from "./tool-versions.js";

const LOCKFILE_BY_KIND = {
	pnpm: "pnpm-lock.yaml",
	npm: "package-lock.json",
	yarn1: "yarn.lock",
} as const;
const MARKER = ".bot-nodekey";

/**
 * Orchestrator phase emitted once dependency installs finish. A frozen
 * `pnpm install` still fetches `configDependencies` from the registry (verified
 * on pnpm 12.25.1), so the network policy that follows this phase must not be
 * applied until installs are done; otherwise a root that declares
 * `configDependencies` exits nonzero and is reported `failed`.
 */
export const DEPS_DONE_PHASE = "deps_done";

/**
 * The hardened `pnpm install` argv (spec section 10b). `--no-runtime` stops
 * pnpm provisioning a Node.js runtime from `devEngines.runtime`. With
 * `import: true` the argv omits `--frozen-lockfile`, for the install that
 * follows a `pnpm import`. With `registry` the registry is pinned on the
 * command line: a project `.npmrc` `registry=` otherwise overrides the user's
 * config and redirects fetches (verified on pnpm 12.25.1, hardening test), so
 * production callers must pass it.
 */
export function pnpmInstallArgs(a: {
	root: string;
	storeDir: string;
	import?: boolean;
	registry?: string;
}): string[] {
	return [
		"install",
		"--dir",
		a.root,
		...(a.import ? [] : ["--frozen-lockfile"]),
		"--prefer-offline",
		"--ignore-scripts",
		"--ignore-pnpmfile",
		"--pm-on-fail=ignore",
		"--store-dir",
		a.storeDir,
		"--config.confirm-modules-purge=false",
		"--config.enable-global-virtual-store=false",
		"--no-runtime",
		...registryArgs(a.registry),
	];
}

const registryArgs = (registry: string | undefined) =>
	registry === undefined ? [] : ["--registry", registry];

function pnpmImportArgs(a: {
	root: string;
	storeDir: string;
	registry?: string;
}): string[] {
	return [
		"import",
		"--dir",
		a.root,
		"--ignore-scripts",
		"--ignore-pnpmfile",
		"--pm-on-fail=ignore",
		"--store-dir",
		a.storeDir,
		"--config.confirm-modules-purge=false",
		"--config.enable-global-virtual-store=false",
		"--config.runtime=false",
		...registryArgs(a.registry),
	];
}

function nodekeyOf(kind: NodeRoot["kind"], lockfile: Buffer): string {
	const hash = createHash("sha256");
	for (const part of [
		lockfile,
		TOOL_VERSIONS.pnpm,
		pnpmInstallArgs({ root: "", storeDir: "" }).join(" "),
		kind,
	]) {
		const bytes = Buffer.from(part);
		hash.update(`${bytes.length}:`);
		hash.update(bytes);
	}
	return hash.digest("hex").slice(0, 16);
}

async function readOptional(path: string): Promise<Buffer | null> {
	try {
		return await readFile(path);
	} catch (err) {
		if (isErrno(err, "ENOENT")) return null;
		throw err;
	}
}

function failureReason(err: ToolError): string {
	if (err.code === "ENOENT") return "pnpm-not-found";
	if (err.details.timedOutMs !== undefined) return "pnpm-timeout";
	if (err.signal !== null) return "pnpm-killed";
	const last = err.stderr
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "")
		.at(-1);
	return `pnpm-failed: ${(last ?? `exit ${err.exitCode}`).slice(0, 200)}`;
}

/**
 * Installs one Node root with the hardened pnpm command. `package-lock.json`
 * and yarn v1 roots run `pnpm import` first. The install is keyed by
 * `nodekey` (lockfile bytes, pnpm version, flags, kind) stored in
 * `<root>/node_modules/.bot-nodekey`, written only after exit 0 and deleted on
 * any failure. pnpm runs from `<ROOT>/tmp`, never from inside the worktree, so
 * a repo `packageManager` pin cannot redirect it. Skipped roots (yarn Berry,
 * bun) and failures are reported, never thrown.
 */
export async function installNodeRoot(
	root: NodeRoot,
	a: {
		worktree: string;
		layout: Layout;
		env: Record<string, string>;
		pnpmBin: string;
		registry?: string;
		timeoutMs?: number;
	},
): Promise<{
	status: "installed" | "cached" | "skipped" | "failed";
	nodekey?: string;
	reason?: string;
}> {
	if (root.skipped !== null) return { status: "skipped", reason: root.skipped };
	const dir = join(a.worktree, root.dir);
	const lockfile = await readOptional(join(dir, LOCKFILE_BY_KIND[root.kind]));
	if (lockfile === null)
		return { status: "failed", reason: "lockfile-missing" };

	const nodekey = nodekeyOf(root.kind, lockfile);
	const marker = join(dir, "node_modules", MARKER);
	const current = await readOptional(marker);
	if (current?.toString("utf8") === nodekey) {
		return { status: "cached", nodekey };
	}
	await rm(marker, { force: true });

	const storeDir = join(a.layout.root, "pnpm-store");
	const spawnOpts = {
		cwd: a.layout.tmpDir,
		env: a.env,
		timeoutMs: a.timeoutMs,
	};
	await mkdir(a.layout.tmpDir, { recursive: true });
	try {
		const needsImport = root.kind !== "pnpm";
		if (needsImport) {
			await runTool(
				a.pnpmBin,
				pnpmImportArgs({ root: dir, storeDir, registry: a.registry }),
				spawnOpts,
			);
		}
		await runTool(
			a.pnpmBin,
			pnpmInstallArgs({
				root: dir,
				storeDir,
				import: needsImport,
				registry: a.registry,
			}),
			spawnOpts,
		);
	} catch (err) {
		if (!(err instanceof ToolError)) throw err;
		return { status: "failed", reason: failureReason(err) };
	}

	await mkdir(join(dir, "node_modules"), { recursive: true });
	await writeFile(`${marker}.tmp`, nodekey);
	await rename(`${marker}.tmp`, marker);
	return { status: "installed", nodekey };
}
