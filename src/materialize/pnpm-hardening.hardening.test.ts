import { mkdir, mkdtemp, readdir, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildEnv } from "./env.js";
import {
	buildHostileRepo,
	type RegistryPackage,
	writeHostileNpmrc,
} from "./hostile-node-repo.js";
import { installNodeRoot, pnpmInstallArgs } from "./node-install.js";
import { layoutFor } from "./paths.js";
import { runTool, ToolError } from "./run-tool.js";

vi.setConfig({ testTimeout: 300_000, hookTimeout: 300_000 });

const PNPM_BIN = process.env.PNPM_BIN;
const INSTALL_TIMEOUT_MS = 240_000;

let server: Server;
let origin = "";
let packages: RegistryPackage[] = [];
let requests: string[] = [];

beforeAll(async () => {
	if (PNPM_BIN === undefined) {
		throw new Error(
			"PNPM_BIN must point at the pinned pnpm (scripts/fetch-pnpm.ts)",
		);
	}
	server = createServer((req, res) => {
		const path = decodeURIComponent(req.url ?? "");
		requests.push(path);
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
								tarball: `${origin}/registry/${meta.name}/-/${meta.name}-${meta.version}.tgz`,
								integrity: meta.integrity,
							},
						},
					},
				}),
			);
			return;
		}
		const tar = packages.find(
			(p) => path === `/registry/${p.name}/-/${p.name}-${p.version}.tgz`,
		);
		if (tar) {
			res.setHeader("content-type", "application/octet-stream");
			res.end(tar.tarball);
			return;
		}
		res.statusCode = 404;
		res.end("{}");
	});
	await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
	origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(async () => {
	await new Promise<void>((r) => server.close(() => r()));
});

const isCanaryRequest = (path: string) => !path.startsWith("/registry/");

async function walk(dir: string): Promise<string[]> {
	const out: string[] = [];
	for (const entry of await readdir(dir, { withFileTypes: true }).catch(
		() => [],
	)) {
		const full = join(dir, entry.name);
		out.push(full);
		if (entry.isDirectory() && !entry.isSymbolicLink())
			out.push(...(await walk(full)));
	}
	return out;
}

interface Outcome {
	exit: "ok" | "failed";
	stderr: string;
	canaryFiles: string[];
	canaryRequests: string[];
	registryRequests: string[];
	base: string;
	repo: string;
	root: string;
	home: string;
	elapsedMs: number;
}

async function scenario(opts: {
	transform?: (argv: string[]) => string[];
	hostileNpmrc?: boolean;
	pinRegistry?: boolean;
}): Promise<Outcome> {
	const base = await mkdtemp(join(tmpdir(), "pnpm-hardening-"));
	const repo = join(base, "repo");
	const root = join(base, "root");
	const home = join(base, "home");
	const canaryDir = join(base, "canary");
	await mkdir(repo, { recursive: true });
	await mkdir(join(root, "tmp"), { recursive: true });
	await mkdir(home, { recursive: true });
	requests = [];
	const canaryUrl = `${origin}/canary`;
	packages = (await buildHostileRepo(repo, canaryUrl, canaryDir)).packages;
	const extra = {
		PATH: `${dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
	};
	const userRc = `registry=${origin}/registry/\n`;
	const setupHome = join(base, "setup-home");
	await mkdir(setupHome, { recursive: true });
	await writeFile(join(setupHome, ".npmrc"), userRc);
	await writeFile(join(home, ".npmrc"), userRc);
	await runTool(
		PNPM_BIN as string,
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
		},
	);
	const env = buildEnv({ home, root, extra });
	const storeDir = join(root, "pnpm-store");
	if (opts.hostileNpmrc) await writeHostileNpmrc(repo, canaryUrl);
	requests = [];

	const started = Date.now();
	let exit: Outcome["exit"] = "ok";
	let stderr = "";
	const registry =
		opts.pinRegistry === false ? undefined : `${origin}/registry/`;
	if (opts.transform || opts.pinRegistry === false) {
		try {
			await runTool(
				PNPM_BIN as string,
				(opts.transform ?? ((argv) => argv))(
					pnpmInstallArgs({ root: repo, storeDir, registry }),
				),
				{ cwd: join(root, "tmp"), env, timeoutMs: INSTALL_TIMEOUT_MS },
			);
		} catch (err) {
			if (!(err instanceof ToolError)) throw err;
			exit = "failed";
			stderr = err.stderr;
		}
	} else {
		const result = await installNodeRoot(
			{ dir: ".", kind: "pnpm", skipped: null },
			{
				worktree: repo,
				layout: layoutFor(root),
				env,
				pnpmBin: PNPM_BIN as string,
				registry,
				timeoutMs: INSTALL_TIMEOUT_MS,
			},
		);
		exit = result.status === "installed" ? "ok" : "failed";
		stderr = "reason" in result ? result.reason : "";
	}
	const elapsedMs = Date.now() - started;
	return {
		exit,
		stderr,
		canaryFiles: await readdir(canaryDir).catch(() => []),
		canaryRequests: requests.filter(isCanaryRequest),
		registryRequests: requests.filter((r) => !isCanaryRequest(r)),
		base,
		repo,
		root,
		home,
		elapsedMs,
	};
}

const cleanup = (o: Outcome) => rm(o.base, { recursive: true, force: true });

const without = (flag: string) => (argv: string[]) =>
	argv.filter((a) => a !== flag);

const PROVISIONED_RE = /(?:^|[/@])(?:node-v\d|nodejs|node@runtime|pnpm@\d)/;
const PROVISION_REQUEST_RE = /^\/registry\/(?:pnpm|node)(?:[/@]|$)/;
const PROJECT_PACKAGE_RE = /(?:evil-dep|plain-dep|hostile-app)/;

async function findLinksDirs(store: string): Promise<string[]> {
	return (await walk(store)).filter((p) => p.endsWith("/links"));
}

describe("hardened pnpm install against a hostile repo", () => {
	it("runs no hook, makes no canary request and installs only into the pinned store", async () => {
		const o = await scenario({});
		try {
			expect(o.exit).toBe("ok");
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
			for (const links of await findLinksDirs(store)) {
				const entries = await walk(links);
				expect(entries.filter((p) => PROJECT_PACKAGE_RE.test(p))).toEqual([]);
			}
			const homeEntries = await walk(o.home);
			expect(homeEntries.filter((p) => PROVISIONED_RE.test(p))).toEqual([]);
			expect((await walk(store)).filter((p) => PROVISIONED_RE.test(p))).toEqual(
				[],
			);
			expect(o.elapsedMs).toBeLessThan(INSTALL_TIMEOUT_MS);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: without --ignore-scripts lifecycle scripts run and hit the canary", async () => {
		const o = await scenario({ transform: without("--ignore-scripts") });
		try {
			expect(o.canaryFiles.length).toBeGreaterThan(0);
			expect(o.canaryRequests.length).toBeGreaterThan(0);
		} finally {
			await cleanup(o);
		}
	});

	it("negative control: without --ignore-pnpmfile the pnpmfiles run and hit the canary", async () => {
		const o = await scenario({ transform: without("--ignore-pnpmfile") });
		try {
			expect(o.canaryFiles.some((f) => f.includes("pnpmfile"))).toBe(true);
			expect(o.canaryRequests.length).toBeGreaterThan(0);
		} finally {
			await cleanup(o);
		}
	});

	it("hostile project .npmrc: no canary file and no canary request", async () => {
		const o = await scenario({
			hostileNpmrc: true,
		});
		try {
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
});
