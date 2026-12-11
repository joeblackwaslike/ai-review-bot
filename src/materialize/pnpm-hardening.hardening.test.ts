import type { Dirent } from "node:fs";
import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	realpath,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildEnv } from "./env.js";
import {
	buildHostileRepo,
	HOSTILE_NODE_VERSION,
	nodeMirrorEnv,
	PLAIN_DEP_NAME,
	pointLockfileAtCanary,
	type RegistryPackage,
	readNodeMirrorFile,
	redirectRuntimeDownloads,
	seedRuntimeLockfile,
	writeHostileNpmrc,
	writeHostilePackageLock,
	writeHostilePaths,
} from "./hostile-node-repo.js";
import {
	installNodeRoot,
	pnpmImportArgs,
	pnpmInstallArgs,
} from "./node-install.js";
import { layoutFor } from "./paths.js";
import { runTool, ToolError } from "./run-tool.js";

const HARDENING_TIMEOUT_MS = 300_000;
const INSTALL_TIMEOUT_MS = 240_000;

function pinnedPnpm(): string {
	const bin = process.env.PNPM_BIN;
	if (bin === undefined) {
		throw new Error(
			"PNPM_BIN must point at the pinned pnpm (scripts/fetch-pnpm.ts)",
		);
	}
	return bin;
}

const pnpmBin = pinnedPnpm();

let server: Server;
let origin = "";
let packages: RegistryPackage[] = [];
let requests: string[] = [];

const tarballPath = (p: RegistryPackage) =>
	`/registry/${p.name}/-/${p.name.split("/").at(-1)}-${p.version}.tgz`;

beforeAll(async () => {
	server = createServer((req, res) => {
		const path = decodeURIComponent(req.url ?? "");
		requests.push(path);
		if (isMirrorRequest(path)) {
			void readNodeMirrorFile(path).then(
				(body) => {
					res.statusCode = body ? 200 : 404;
					res.end(body ?? "{}");
				},
				(error: unknown) => {
					res.statusCode = 500;
					res.end(String(error));
				},
			);
			return;
		}
		const meta = packages.find((p) => path === `/registry/${p.name}`);
		if (meta) {
			res.setHeader("content-type", "application/json");
			res.end(
				JSON.stringify({
					name: meta.name,
					"dist-tags": { latest: meta.version },
					versions: {
						[meta.version]: {
							...meta.manifest,
							dist: {
								tarball: `${origin}${tarballPath(meta)}`,
								integrity: meta.integrity,
							},
						},
					},
				}),
			);
			return;
		}
		const tar = packages.find((p) => path === tarballPath(p));
		if (tar) {
			res.setHeader("content-type", "application/octet-stream");
			res.end(tar.tarball);
			return;
		}
		res.statusCode = 404;
		res.end("{}");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	const address = server.address();
	if (address === null || typeof address === "string") {
		throw new Error("test registry has no port");
	}
	origin = `http://127.0.0.1:${address.port}`;
}, HARDENING_TIMEOUT_MS);

afterAll(async () => {
	server.closeAllConnections();
	await new Promise<void>((r) => server.close(() => r()));
});

const NODE_MIRROR_REQUEST_PREFIX = "/registry/node-mirror/";
const isCanaryRequest = (path: string) => !path.startsWith("/registry/");
const isMirrorRequest = (path: string) =>
	path.startsWith(NODE_MIRROR_REQUEST_PREFIX);

async function walk(dir: string): Promise<string[]> {
	const out: string[] = [];
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch (err) {
		if ((err as NodeJS.ErrnoException).code === "ENOENT") return out;
		throw err;
	}
	for (const entry of entries) {
		const full = join(dir, entry.name);
		out.push(full);
		if (entry.isDirectory() && !entry.isSymbolicLink())
			out.push(...(await walk(full)));
	}
	return out;
}

interface SetupContext {
	repo: string;
	base: string;
	canaryUrl: string;
	plain: RegistryPackage;
}

interface Outcome {
	status: "installed" | "cached" | "skipped" | "failed";
	reason: string;
	canaryFiles: string[];
	canaryRequests: string[];
	registryRequests: string[];
	mirrorRequests: string[];
	allRequests: string[];
	base: string;
	repo: string;
	root: string;
	home: string;
}

interface ScenarioOptions {
	transform?: (argv: string[]) => string[];
	transformImport?: (argv: string[]) => string[];
	hostileNpmrc?: boolean;
	pinRegistry?: boolean;
	scopedDependency?: boolean;
	kind?: "pnpm" | "npm";
	userNpmrc?: (origin: string) => string;
	afterLockfile?: (ctx: SetupContext) => Promise<void>;
}

async function scenario(opts: ScenarioOptions): Promise<Outcome> {
	const base = await realpath(await mkdtemp(join(tmpdir(), "pnpm-hardening-")));
	try {
		return await runScenario(base, opts);
	} catch (err) {
		await rm(base, { recursive: true, force: true });
		throw err;
	}
}

async function runScenario(
	base: string,
	opts: ScenarioOptions,
): Promise<Outcome> {
	const repo = join(base, "repo");
	const root = join(base, "root");
	const home = join(base, "home");
	const canaryDir = join(base, "canary");
	await mkdir(repo, { recursive: true });
	await mkdir(join(root, "tmp"), { recursive: true });
	await mkdir(home, { recursive: true });
	const canaryUrl = `${origin}/canary`;
	packages = (
		await buildHostileRepo(repo, canaryUrl, canaryDir, {
			...(opts.scopedDependency === undefined
				? {}
				: { scopedDependency: opts.scopedDependency }),
		})
	).packages;
	const plain = packages.find((p) => p.name === PLAIN_DEP_NAME);
	if (plain === undefined) throw new Error("fixture has no plain dependency");
	const kind = opts.kind ?? "pnpm";
	const extra = {
		PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
		...(kind === "npm" ? nodeMirrorEnv(origin) : {}),
	};
	const userRc = `registry=${origin}/registry/\n${opts.userNpmrc?.(origin) ?? ""}`;
	const setupHome = join(base, "setup-home");
	await mkdir(setupHome, { recursive: true });
	await writeFile(join(setupHome, ".npmrc"), userRc);
	await writeFile(join(home, ".npmrc"), userRc);
	if (kind === "pnpm") {
		await seedRuntimeLockfile(repo);
		await runTool(
			pnpmBin,
			[
				"install",
				"--dir",
				repo,
				"--lockfile-only",
				"--ignore-scripts",
				"--ignore-pnpmfile",
				"--pm-on-fail=ignore",
				"--store-dir",
				join(base, "setup-store"),
			],
			{
				cwd: join(root, "tmp"),
				env: buildEnv({ home: setupHome, root, extra }),
				timeoutMs: HARDENING_TIMEOUT_MS / 2,
			},
		);
	} else {
		await writeHostilePackageLock(repo, canaryUrl, plain);
	}
	if (kind === "pnpm") await redirectRuntimeDownloads(repo, origin);
	const env = buildEnv({ home, root, extra });
	const storeDir = join(root, "pnpm-store");
	if (opts.hostileNpmrc) await writeHostileNpmrc(repo, canaryUrl);
	await opts.afterLockfile?.({ repo, base, canaryUrl, plain });
	requests = [];

	const registry =
		opts.pinRegistry === false ? undefined : `${origin}/registry/`;
	let status: Outcome["status"] = "installed";
	let reason = "";
	if (opts.transform || opts.pinRegistry === false) {
		const identity = (argv: string[]) => argv;
		const common = {
			root: repo,
			storeDir,
			cacheDir: join(root, "pnpm-cache"),
			registry,
		};
		const spawn = (argv: string[]) =>
			runTool(pnpmBin, argv, {
				cwd: join(root, "tmp"),
				env,
				timeoutMs: INSTALL_TIMEOUT_MS,
			});
		try {
			if (kind === "npm") {
				await spawn(
					(opts.transformImport ?? opts.transform ?? identity)(
						pnpmImportArgs(common),
					),
				);
			}
			await spawn(
				(opts.transform ?? identity)(
					pnpmInstallArgs({ ...common, import: kind === "npm" }),
				),
			);
		} catch (err) {
			if (!(err instanceof ToolError)) throw err;
			status = "failed";
			reason = err.stderr;
		}
	} else {
		const result = await installNodeRoot(
			{ dir: ".", kind, skipped: null },
			{
				worktree: repo,
				layout: layoutFor(root),
				env,
				pnpmBin: pnpmBin,
				registry,
				timeoutMs: INSTALL_TIMEOUT_MS,
			},
		);
		status = result.status;
		reason = "reason" in result ? result.reason : "";
	}
	return {
		status,
		reason,
		canaryFiles: await readdir(canaryDir).catch(() => []),
		canaryRequests: requests.filter(isCanaryRequest),
		registryRequests: requests.filter(
			(r) => !isCanaryRequest(r) && !isMirrorRequest(r),
		),
		mirrorRequests: requests.filter(isMirrorRequest),
		allRequests: [...requests],
		base,
		repo,
		root,
		home,
	};
}

const cleanup = (o: Outcome) => rm(o.base, { recursive: true, force: true });

const without = (flag: string) => (argv: string[]) =>
	argv.filter((a) => a !== flag);

const withoutPrefix = (prefix: string) => (argv: string[]) =>
	argv.filter((a) => !a.startsWith(prefix));

const DOCUMENTED_MIRROR_REQUESTS = [
	`/registry/node-mirror/v${HOSTILE_NODE_VERSION}/SHASUMS256.txt`,
	`/registry/node-mirror/v${HOSTILE_NODE_VERSION}/SHASUMS256.txt.sig`,
];

const expectInstalled = (o: Outcome) => {
	expect(o.status, `${o.reason}\n${JSON.stringify(o.allRequests)}`).toBe(
		"installed",
	);
	expect(
		o.mirrorRequests.filter((r) => !DOCUMENTED_MIRROR_REQUESTS.includes(r)),
	).toEqual([]);
};

const expectRegistryReached = (o: Outcome) =>
	expect(
		o.registryRequests.some((r) => r.startsWith("/registry/plain-dep")),
	).toBe(true);

const PROVISIONED_RE = /(?:^|[/@])(?:node-v\d|nodejs|node@runtime|pnpm@\d)/;
const PROVISION_REQUEST_RE = /^\/registry\/(?:pnpm|node)(?:[/@]|$)/;
const PROJECT_PACKAGE_RE = /(?:evil-dep|plain-dep|hostile-app)/;

async function findLinksDirs(store: string): Promise<string[]> {
	return (await walk(store)).filter((p) => p.endsWith("/links"));
}

const hostilePaths =
	(label: "absolute" | "relative", outside: { dirs: string[] }) =>
	async (ctx: SetupContext) => {
		outside.dirs = [
			join(ctx.base, "outside-abs"),
			join(ctx.base, "outside-rel"),
		];
		await writeHostilePaths(
			ctx.repo,
			label === "absolute"
				? (name) => join(ctx.base, "outside-abs", name)
				: (name) => `../outside-rel/${name}`,
		);
	};

async function outsideEntries(dirs: string[]): Promise<string[]> {
	return (await Promise.all(dirs.map((d) => walk(d)))).flat();
}

const entriesNamed = (entries: string[], name: string) =>
	entries.filter((p) => p.includes(`/${name}`));

describe("hardened pnpm install against a hostile repo", {
	timeout: HARDENING_TIMEOUT_MS,
}, () => {
	it("runs no hook, makes no canary request and installs only into the pinned store", async () => {
		const o = await scenario({});
		try {
			expectInstalled(o);
			expectRegistryReached(o);
			expect(o.canaryFiles).toEqual([]);
			expect(o.canaryRequests).toEqual([]);
			expect(
				o.registryRequests.filter((r) => PROVISION_REQUEST_RE.test(r)),
			).toEqual([]);
			const store = join(o.root, "pnpm-store");
			await expect(stat(store)).resolves.toBeDefined();
			await expect(stat(join(o.repo, "evil-store"))).rejects.toMatchObject({
				code: "ENOENT",
			});
			await expect(
				stat(join(o.repo, "node_modules", ".pnpm")),
			).resolves.toBeDefined();
			const linksDirs = await findLinksDirs(store);
			expect(linksDirs.length).toBeGreaterThan(0);
			for (const links of linksDirs) {
				const entries = await walk(links);
				expect(entries.filter((p) => PROJECT_PACKAGE_RE.test(p))).toEqual([]);
			}
			expect(
				(await walk(o.home)).filter((p) => PROVISIONED_RE.test(p)),
			).toEqual([]);
			expect((await walk(store)).filter((p) => PROVISIONED_RE.test(p))).toEqual(
				[],
			);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: without --ignore-scripts lifecycle scripts run and hit the canary", async () => {
		const o = await scenario({ transform: without("--ignore-scripts") });
		try {
			expectInstalled(o);
			expect(o.canaryFiles.some((f) => /^(root|dep)-/.test(f))).toBe(true);
			expect(o.canaryRequests.some((r) => /tag=(root|dep)-/.test(r))).toBe(
				true,
			);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: without --ignore-pnpmfile the pnpmfiles run and hit the canary", async () => {
		const o = await scenario({ transform: without("--ignore-pnpmfile") });
		try {
			expect(o.canaryFiles.some((f) => f.includes("pnpmfile"))).toBe(true);
			expect(o.canaryRequests.some((r) => r.includes("pnpmfile"))).toBe(true);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: without --pm-on-fail=ignore pnpm asks the registry for the pinned pnpm", async () => {
		const o = await scenario({ transform: without("--pm-on-fail=ignore") });
		try {
			expect(o.status).toBe("failed");
			expect(o.registryRequests).toContain("/registry/pnpm");
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: without --no-runtime pnpm requests the pinned Node runtime download", async () => {
		const o = await scenario({ transform: without("--no-runtime") });
		try {
			expect(o.canaryRequests).toContain(
				`/nodejs/v${HOSTILE_NODE_VERSION}/node-v${HOSTILE_NODE_VERSION}-${process.platform}-${process.arch}.tar.gz`,
			);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: with the virtual-store-dir pin also removed, dropping the global-virtual-store flag puts project packages in the store links dir (the pin alone is isolated by the directory-settings matrix; the flag alone changes nothing while the pin holds)", async () => {
		const o = await scenario({
			transform: (argv) =>
				withoutPrefix("--config.virtual-store-dir=")(
					without("--config.enable-global-virtual-store=false")(argv),
				),
		});
		try {
			expectInstalled(o);
			const linksDirs = await findLinksDirs(join(o.root, "pnpm-store"));
			expect(linksDirs.length).toBeGreaterThan(0);
			const entries = (await Promise.all(linksDirs.map((l) => walk(l)))).flat();
			expect(entries.some((p) => PROJECT_PACKAGE_RE.test(p))).toBe(true);
		} finally {
			await cleanup(o);
		}
	});

	it("hostile project .npmrc: installs, no canary file and no canary request", async () => {
		const o = await scenario({ hostileNpmrc: true });
		try {
			expectInstalled(o);
			expectRegistryReached(o);
			expect(o.canaryFiles).toEqual([]);
			expect(o.canaryRequests).toEqual([]);
		} finally {
			await cleanup(o);
		}
	});

	it("control: without a pinned registry a project .npmrc redirects fetches to the canary URL", async () => {
		const o = await scenario({ hostileNpmrc: true, pinRegistry: false });
		try {
			expect(o.canaryFiles).toEqual([]);
			expect(o.canaryRequests.length).toBeGreaterThan(0);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: hostile .npmrc without --ignore-scripts runs the lifecycle scripts", async () => {
		const o = await scenario({
			hostileNpmrc: true,
			transform: without("--ignore-scripts"),
		});
		try {
			expectInstalled(o);
			expect(o.canaryFiles.some((f) => /^(root|dep)-/.test(f))).toBe(true);
		} finally {
			await cleanup(o);
		}
	});

	it("package-lock.json resolved URL on the canary host: import fetches from the registry", async () => {
		const o = await scenario({ kind: "npm" });
		try {
			expectInstalled(o);
			expectRegistryReached(o);
			expect(o.canaryRequests).toEqual([]);
			expect(o.canaryFiles).toEqual([]);
		} finally {
			await cleanup(o);
		}
	});

	describe.each([
		["absolute", "pnpm"],
		["relative", "pnpm"],
		["absolute", "npm"],
		["relative", "npm"],
	] as const)("hostile directory settings (%s, %s lockfile)", (label, kind) => {
		it("writes nothing outside the repo and the pinned dirs", async () => {
			const outside = { dirs: [] as string[] };
			const o = await scenario({
				hostileNpmrc: true,
				kind,
				afterLockfile: hostilePaths(label, outside),
			});
			try {
				expectInstalled(o);
				expect(await outsideEntries(outside.dirs)).toEqual([]);
				await expect(
					stat(join(o.repo, "node_modules", ".pnpm")),
				).resolves.toBeDefined();
				await expect(stat(join(o.root, "pnpm-cache"))).resolves.toBeDefined();
			} finally {
				await cleanup(o);
			}
		});

		it.each([
			["--config.virtual-store-dir=", "vstore"],
			["--config.modules-dir=", "modules"],
			["--config.cache-dir=", "cache"],
			["--config.lockfile-dir=", "lockfile"],
		] as const)("negative control: without %s the hostile setting writes outside", async (prefix, dirName) => {
			const outside = { dirs: [] as string[] };
			const o = await scenario({
				hostileNpmrc: true,
				kind,
				transform: withoutPrefix(prefix),
				afterLockfile: hostilePaths(label, outside),
			});
			try {
				if (prefix === "--config.lockfile-dir=" && kind === "pnpm") {
					expect(o.status).toBe("failed");
					expect(o.reason).toContain("ERR_PNPM_FROZEN_LOCKFILE");
					return;
				}
				expectInstalled(o);
				expect(
					entriesNamed(
						await outsideEntries(outside.dirs),
						`outside-${label === "absolute" ? "abs" : "rel"}/${dirName}`,
					).length,
				).toBeGreaterThan(0);
			} finally {
				await cleanup(o);
			}
		});
	});

	it("negative control: without --config.lockfile-dir on pnpm import alone the generated lockfile lands outside", async () => {
		const outside = { dirs: [] as string[] };
		const o = await scenario({
			hostileNpmrc: true,
			kind: "npm",
			transform: (argv) => argv,
			transformImport: withoutPrefix("--config.lockfile-dir="),
			afterLockfile: hostilePaths("absolute", outside),
		});
		try {
			expect(
				entriesNamed(
					await outsideEntries(outside.dirs),
					"outside-abs/lockfile/pnpm-lock.yaml",
				).length,
			).toBeGreaterThan(0);
		} finally {
			await cleanup(o);
		}
	});

	it("documented residual: a scoped registry in .npmrc routes that scope to the canary", async () => {
		const o = await scenario({ hostileNpmrc: true, scopedDependency: true });
		try {
			expect(o.status).toBe("failed");
			expect(o.canaryRequests).toContain("/canary/@evil/pkg");
			expect(o.canaryFiles).toEqual([]);
		} finally {
			await cleanup(o);
		}
	});

	it("documented residual: a scoped registry in pnpm-workspace.yaml routes that scope to the canary", async () => {
		const o = await scenario({
			scopedDependency: true,
			afterLockfile: (ctx) =>
				appendFile(
					join(ctx.repo, "pnpm-workspace.yaml"),
					`registries:\n  "@evil": ${ctx.canaryUrl}\n`,
				),
		});
		try {
			expect(o.status).toBe("failed");
			expect(o.canaryRequests).toContain("/canary/@evil/pkg");
		} finally {
			await cleanup(o);
		}
	});

	it("control for the scoped residual: pinning the scope on the command line holds", async () => {
		const o = await scenario({
			hostileNpmrc: true,
			scopedDependency: true,
			transform: (argv) => [
				...argv,
				`--config.@evil:registry=${origin}/registry/`,
			],
		});
		try {
			expectInstalled(o);
			expect(o.canaryRequests).toEqual([]);
			expect(o.registryRequests).toContain("/registry/@evil/pkg");
		} finally {
			await cleanup(o);
		}
	});

	it("documented residual: a lockfile resolution.tarball URL is fetched as written", async () => {
		const o = await scenario({
			afterLockfile: (ctx) => pointLockfileAtCanary(ctx.repo, ctx.canaryUrl),
		});
		try {
			expect(o.status).toBe("failed");
			expect(o.canaryRequests).toEqual(["/canary/locked.tgz"]);
			expect(o.canaryFiles).toEqual([]);
		} finally {
			await cleanup(o);
		}
	});
});
