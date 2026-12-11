import { createHash, randomUUID } from "node:crypto";
import {
	lstat,
	mkdir,
	readFile,
	realpath,
	rename,
	rm,
	writeFile,
} from "node:fs/promises";
import { dirname, isAbsolute, join } from "node:path";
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
const MANIFEST_FILES = ["package.json", "pnpm-workspace.yaml"] as const;
const DEFAULT_TIMEOUT_MS = 10 * 60 * 1000;
const MAX_REASON_TAIL = 200;
const ERR_PNPM_RE = /ERR_PNPM_/;
const OVERFLOW_CODE = "ERR_CHILD_PROCESS_STDIO_MAXBUFFER";

/**
 * Orchestrator phase emitted once dependency installs finish. A frozen
 * `pnpm install` still fetches `configDependencies` from the registry (verified
 * on pnpm 12.25.1), so the network policy that follows this phase must not be
 * applied until installs are done; otherwise a root that declares
 * `configDependencies` exits nonzero and is reported `failed`.
 */
export const DEPS_DONE_PHASE = "deps_done";

/** Outcome of `installNodeRoot`: a `nodekey` on success, a `reason` otherwise. */
export type NodeInstallResult =
	| { status: "installed" | "cached"; nodekey: string }
	| { status: "skipped" | "failed"; reason: string };

type Phase = "import" | "install";

/**
 * The hardened `pnpm install` argv (spec section 10b). `--no-runtime` stops
 * pnpm provisioning a Node.js runtime from `devEngines.runtime`. With
 * `import: true` the argv omits `--frozen-lockfile`, for the install that
 * follows a `pnpm import`. `--config.virtual-store-dir`, `--config.modules-dir`,
 * `--config.cache-dir` and `--config.lockfile-dir` (plus `--store-dir`) pin
 * where pnpm writes, so a repo `.npmrc` or `pnpm-workspace.yaml` cannot send
 * those writes outside `<root>` and the layout's store and cache dirs. Each pin
 * has a negative control in the hardening test (pnpm 12.25.1) that shows the
 * out-of-tree write when it is removed; a frozen pnpm-kind install without the
 * `lockfile-dir` pin fails closed instead. A hostile `stateDir` was never
 * observed to be written and is not pinned. A committed `node_modules` symlink
 * is not handled here: the cache repo sets `core.symlinks=false`
 * (`cache.ts`), so it checks out as a plain file.
 *
 * With `registry` the default registry is pinned on the command line, which
 * overrides a repo `.npmrc` `registry=` and a workspace-file `registry` or
 * `registries.default` (verified). It does not pin the rest of the egress:
 * a scoped registry (`@scope:registry` in `.npmrc`, `registries` in
 * `pnpm-workspace.yaml`) still routes that scope's packages to the repo's host,
 * and a lockfile `resolution.tarball` URL is fetched as written. A
 * `package-lock.json` `resolved` URL is not followed by `pnpm import` (verified).
 * Egress control for the install phase belongs to the network policy
 * (bead gm2e, spec section 9), not to this argv.
 */
export function pnpmInstallArgs(a: {
	root: string;
	storeDir: string;
	cacheDir: string;
	import?: boolean | undefined;
	registry?: string | undefined;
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
		`--config.virtual-store-dir=${join(a.root, "node_modules", ".pnpm")}`,
		"--config.modules-dir=node_modules",
		`--config.cache-dir=${a.cacheDir}`,
		`--config.lockfile-dir=${a.root}`,
		"--no-runtime",
		...registryArgs(a.registry),
	];
}

const registryArgs = (registry: string | undefined) =>
	registry === undefined ? [] : ["--registry", registry];

/**
 * The hardened `pnpm import` argv that precedes a non-frozen install for
 * `package-lock.json` and yarn v1 roots. It pins `cache-dir` and `lockfile-dir`
 * the same way `pnpmInstallArgs` does, so the generated `pnpm-lock.yaml` lands
 * in `root`.
 */
export function pnpmImportArgs(a: {
	root: string;
	storeDir: string;
	cacheDir: string;
	registry?: string | undefined;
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
		`--config.cache-dir=${a.cacheDir}`,
		`--config.lockfile-dir=${a.root}`,
		...registryArgs(a.registry),
	];
}

function nodekeyOf(
	kind: NodeRoot["kind"],
	lockfile: Buffer,
	manifests: (Buffer | null)[],
	registry: string | undefined,
): string {
	const imports = kind !== "pnpm";
	const argv = { root: "", storeDir: "", cacheDir: "", registry };
	const hash = createHash("sha256");
	for (const part of [
		lockfile,
		...manifests.flatMap((m) => [m === null ? "0" : "1", m ?? ""]),
		TOOL_VERSIONS.pnpm,
		pnpmInstallArgs({ ...argv, import: imports }).join(" "),
		imports ? pnpmImportArgs(argv).join(" ") : "",
		kind,
	]) {
		const bytes = Buffer.from(part);
		hash.update(`${bytes.length}:`);
		hash.update(bytes);
	}
	return hash.digest("hex").slice(0, 16);
}

const markerPathOf = (layout: Layout, worktree: string, rootDir: string) =>
	join(
		layout.root,
		"node-keys",
		createHash("sha256")
			.update(`${worktree}\0${rootDir}`)
			.digest("hex")
			.slice(0, 32),
	);

async function readOptional(path: string): Promise<Buffer | null> {
	try {
		return await readFile(path);
	} catch (error) {
		if (isErrno(error, "ENOENT")) return null;
		throw error;
	}
}

async function isRealDirectory(path: string): Promise<boolean> {
	try {
		return (await lstat(path)).isDirectory();
	} catch (error) {
		if (isErrno(error, "ENOENT")) return false;
		throw error;
	}
}

const UNSAFE_CHARS = /[\p{Cc}\p{Cf}\u2028\u2029`]/gu;

const printable = (text: string): string => text.replaceAll(UNSAFE_CHARS, "");

function failureReason(err: ToolError, phase: Phase): string {
	if (err.code === "ENOENT") return "pnpm-not-found";
	if (err.code === OVERFLOW_CODE) return `pnpm-${phase}-output-overflow`;
	if (err.details.timedOutMs !== undefined) return `pnpm-${phase}-timeout`;
	if (err.signal !== null) return `pnpm-${phase}-killed`;
	if (err.code !== null) {
		return `pnpm-${phase}-spawn-failed: ${printable(String(err.code))}`;
	}
	const lines = err.stderr
		.split("\n")
		.map((l) => l.trim())
		.filter((l) => l !== "");
	const last =
		[...lines].reverse().find((l) => l.includes("ERR_PNPM_")) ?? lines.at(-1);
	const tail = printable(last ?? `exit ${err.exitCode}`);
	return `pnpm-${phase}-failed: ${tail.slice(0, MAX_REASON_TAIL)}`;
}

/**
 * Installs one Node root with the hardened pnpm command. `package-lock.json`
 * and yarn v1 roots run `pnpm import` first; import and install share one
 * `timeoutMs` budget. The install is keyed by `nodekey` (lockfile, package.json and pnpm-workspace.yaml bytes, pnpm
 * version, install and import argv including the registry, kind). The marker
 * lives under `<layout.root>/node-keys/`, outside the attacker-controlled
 * worktree, is written only after exit 0 and deleted before an install and on
 * any failure; `cached` also requires `<root>/node_modules` to be a real
 * directory. pnpm runs from `<ROOT>/tmp`, never from inside the worktree, so a
 * repo `packageManager` pin cannot redirect it. Skipped roots (yarn Berry,
 * bun) and every filesystem or spawn failure are returned, never thrown; only
 * a non-absolute `worktree` throws. `maxBuffer` bounds each pnpm run's output.
 */
export async function installNodeRoot(
	root: NodeRoot,
	a: {
		worktree: string;
		layout: Layout;
		env: Record<string, string>;
		pnpmBin: string;
		registry?: string | undefined;
		timeoutMs?: number | undefined;
		maxBuffer?: number | undefined;
	},
): Promise<NodeInstallResult> {
	if (!isAbsolute(a.worktree)) {
		throw new Error(
			`invalid worktree ${JSON.stringify(a.worktree)}: expected an absolute path`,
		);
	}
	if (root.skipped !== null) return { status: "skipped", reason: root.skipped };
	const marker = markerPathOf(a.layout, a.worktree, root.dir);
	const tmpMarker = `${marker}.${randomUUID()}.tmp`;
	try {
		return await install(root, a, marker, tmpMarker);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			status: "failed",
			reason: `install-error: ${printable(message).slice(0, MAX_REASON_TAIL)}`,
		};
	} finally {
		await rm(tmpMarker, { force: true }).catch(() => undefined);
	}
}

async function install(
	root: NodeRoot,
	a: Parameters<typeof installNodeRoot>[1],
	marker: string,
	tmpMarker: string,
): Promise<NodeInstallResult> {
	const dir = join(await realpath(a.worktree), root.dir);
	try {
		const lockfile = await readOptional(join(dir, LOCKFILE_BY_KIND[root.kind]));
		if (lockfile === null) {
			await rm(marker, { force: true });
			return { status: "failed", reason: "lockfile-missing" };
		}

		const manifests = await Promise.all(
			MANIFEST_FILES.map((name) => readOptional(join(dir, name))),
		);
		const nodekey = nodekeyOf(root.kind, lockfile, manifests, a.registry);
		const current = await readOptional(marker);
		if (
			current?.toString("utf8") === nodekey &&
			(await isRealDirectory(join(dir, "node_modules")))
		) {
			return { status: "cached", nodekey };
		}
		await rm(marker, { force: true });
		await mkdir(a.layout.tmpDir, { recursive: true });
		await mkdir(dirname(marker), { recursive: true });

		const storeDir = join(a.layout.root, "pnpm-store");
		const cacheDir = join(a.layout.root, "pnpm-cache");
		const started = Date.now();
		const budgetMs = a.timeoutMs ?? DEFAULT_TIMEOUT_MS;
		const runPhase = async (argv: string[]) => {
			const timeoutMs = remainingMs();
			if (timeoutMs <= 0) {
				throw new ToolError(a.pnpmBin, argv, null, "", { timedOutMs: 0 });
			}
			await runTool(a.pnpmBin, argv, {
				cwd: a.layout.tmpDir,
				env: a.env,
				maxBuffer: a.maxBuffer,
				timeoutMs,
			});
		};
		const remainingMs = () => budgetMs - (Date.now() - started);
		const needsImport = root.kind !== "pnpm";
		let phase: Phase = "import";
		try {
			if (needsImport) {
				await runPhase(
					pnpmImportArgs({
						root: dir,
						storeDir,
						cacheDir,
						registry: a.registry,
					}),
				);
			}
			phase = "install";
			await runPhase(
				pnpmInstallArgs({
					root: dir,
					storeDir,
					cacheDir,
					import: needsImport,
					registry: a.registry,
				}),
			);
		} catch (error) {
			if (!(error instanceof ToolError)) throw error;
			return { status: "failed", reason: failureReason(error, phase) };
		}

		await writeFile(tmpMarker, nodekey);
		await rename(tmpMarker, marker);
		return { status: "installed", nodekey };
	} catch (error) {
		await rm(marker, { force: true }).catch(() => undefined);
		throw error;
	}
}
