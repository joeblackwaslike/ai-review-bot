import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildEnv } from "./env.js";
import {
	DEPS_DONE_PHASE,
	installNodeRoot,
	pnpmInstallArgs,
} from "./node-install.js";
import { layoutFor } from "./paths.js";
import { runTool } from "./run-tool.js";

vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });

const PNPM_BIN = process.env.PNPM_BIN;

interface Fixture {
	base: string;
	worktree: string;
	layout: ReturnType<typeof layoutFor>;
	env: Record<string, string>;
	shim: string;
	calls: string;
}

let fx: Fixture;

async function makeFixture(): Promise<Fixture> {
	const base = await mkdtemp(join(tmpdir(), "node-install-"));
	const root = join(base, "root");
	const home = join(base, "home");
	await mkdir(join(root, "tmp"), { recursive: true });
	await mkdir(home, { recursive: true });
	const worktree = join(base, "wt");
	await mkdir(worktree, { recursive: true });
	const shim = join(base, "pnpm-shim.sh");
	const calls = join(base, "calls.log");
	await writeFile(
		shim,
		`#!/bin/sh\nprintf '%s|%s\\n' "$(pwd -P)" "$*" >> "${calls}"\nexit "$(cat "${base}/exit-code" 2>/dev/null || echo 0)"\n`,
	);
	await chmod(shim, 0o755);
	return {
		base,
		worktree,
		layout: layoutFor(root),
		env: buildEnv({ home, root }),
		shim,
		calls,
	};
}

async function callLines(): Promise<string[]> {
	try {
		return (await readFile(fx.calls, "utf8")).split("\n").filter(Boolean);
	} catch {
		return [];
	}
}

const setExit = (code: number) =>
	writeFile(join(fx.base, "exit-code"), `${code}`);

async function writeProject(
	dir: string,
	files: Record<string, string>,
): Promise<void> {
	await mkdir(join(fx.worktree, dir), { recursive: true });
	for (const [name, text] of Object.entries(files)) {
		await writeFile(join(fx.worktree, dir, name), text);
	}
}

const run = (root: Parameters<typeof installNodeRoot>[0], pnpmBin = fx.shim) =>
	installNodeRoot(root, {
		worktree: fx.worktree,
		layout: fx.layout,
		env: fx.env,
		pnpmBin,
	});

beforeEach(async () => {
	fx = await makeFixture();
});

afterEach(async () => {
	await rm(fx.base, { recursive: true, force: true });
});

describe("pnpmInstallArgs", () => {
	it("is the pinned hardened argv", () => {
		expect(pnpmInstallArgs({ root: "/r", storeDir: "/s/pnpm-store" })).toEqual([
			"install",
			"--dir",
			"/r",
			"--frozen-lockfile",
			"--prefer-offline",
			"--ignore-scripts",
			"--ignore-pnpmfile",
			"--pm-on-fail=ignore",
			"--store-dir",
			"/s/pnpm-store",
			"--config.confirm-modules-purge=false",
			"--config.enable-global-virtual-store=false",
			"--no-runtime",
		]);
	});

	it("drops --frozen-lockfile only when importing", () => {
		const args = pnpmInstallArgs({ root: "/r", storeDir: "/s", import: true });
		expect(args).not.toContain("--frozen-lockfile");
		expect(args).toContain("--ignore-scripts");
		expect(args).toContain("--ignore-pnpmfile");
	});

	it("pins the registry on the command line when given", () => {
		const args = pnpmInstallArgs({
			root: "/r",
			storeDir: "/s",
			registry: "https://registry.example/",
		});
		expect(args.slice(-2)).toEqual(["--registry", "https://registry.example/"]);
	});

	it("never uses --runtime-on-fail", () => {
		expect(
			pnpmInstallArgs({ root: "/r", storeDir: "/s" }).join(" "),
		).not.toContain("runtime-on-fail");
	});
});

describe("DEPS_DONE_PHASE", () => {
	it("names the phase the orchestrator emits", () => {
		expect(DEPS_DONE_PHASE).toBe("deps_done");
	});
});

describe("installNodeRoot with a shim", () => {
	it("skips yarn berry and bun roots without spawning", async () => {
		expect(
			await run({ dir: ".", kind: "yarn1", skipped: "yarn-berry" }),
		).toEqual({
			status: "skipped",
			reason: "yarn-berry",
		});
		expect(await run({ dir: ".", kind: "npm", skipped: "bun" })).toEqual({
			status: "skipped",
			reason: "bun",
		});
		expect(await callLines()).toEqual([]);
	});

	it("installs once, writes the marker, then reports cached without spawning", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock-v1" });
		const first = await run({ dir: ".", kind: "pnpm", skipped: null });
		expect(first.status).toBe("installed");
		expect(first.nodekey).toMatch(/^[0-9a-f]{16}$/);
		const marker = join(fx.worktree, "node_modules", ".bot-nodekey");
		expect(await readFile(marker, "utf8")).toBe(first.nodekey);
		const second = await run({ dir: ".", kind: "pnpm", skipped: null });
		expect(second).toEqual({ status: "cached", nodekey: first.nodekey });
		expect(await callLines()).toHaveLength(1);
	});

	it("spawns from a neutral cwd under the layout tmp dir with the production argv", async () => {
		await writeProject("app", { "pnpm-lock.yaml": "lock" });
		await run({ dir: "app", kind: "pnpm", skipped: null });
		const [line] = await callLines();
		const [cwd, argv] = (line ?? "").split("|");
		expect(cwd).toBe(await realpathOf(fx.layout.tmpDir));
		expect(argv).toBe(
			pnpmInstallArgs({
				root: join(fx.worktree, "app"),
				storeDir: join(fx.layout.root, "pnpm-store"),
			}).join(" "),
		);
	});

	it("changes the nodekey when the lockfile changes", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock-v1" });
		const a = await run({ dir: ".", kind: "pnpm", skipped: null });
		await writeProject(".", { "pnpm-lock.yaml": "lock-v2" });
		const b = await run({ dir: ".", kind: "pnpm", skipped: null });
		expect(b.status).toBe("installed");
		expect(b.nodekey).not.toBe(a.nodekey);
		expect(await callLines()).toHaveLength(2);
	});

	it("removes a stale marker and returns failed on a nonzero exit", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock-v1" });
		await run({ dir: ".", kind: "pnpm", skipped: null });
		await writeProject(".", { "pnpm-lock.yaml": "lock-v2" });
		await setExit(1);
		const result = await run({ dir: ".", kind: "pnpm", skipped: null });
		expect(result.status).toBe("failed");
		expect(result.reason).toMatch(/pnpm/);
		await expect(
			stat(join(fx.worktree, "node_modules", ".bot-nodekey")),
		).rejects.toMatchObject({ code: "ENOENT" });
	});

	it("returns failed when the pnpm binary is missing", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		const result = await run(
			{ dir: ".", kind: "pnpm", skipped: null },
			join(fx.base, "no-such-pnpm"),
		);
		expect(result).toMatchObject({
			status: "failed",
			reason: "pnpm-not-found",
		});
	});

	it("returns failed when the lockfile is missing", async () => {
		await mkdir(fx.worktree, { recursive: true });
		const result = await run({ dir: ".", kind: "pnpm", skipped: null });
		expect(result).toMatchObject({
			status: "failed",
			reason: "lockfile-missing",
		});
		expect(await callLines()).toEqual([]);
	});

	it("runs pnpm import before a non-frozen install for package-lock.json", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		const result = await run({ dir: ".", kind: "npm", skipped: null });
		expect(result.status).toBe("installed");
		const verbs = (await callLines()).map(
			(l) => (l.split("|")[1] ?? "").split(" ")[0],
		);
		expect(verbs).toEqual(["import", "install"]);
		const installLine = (await callLines())[1] ?? "";
		expect(installLine).not.toContain("--frozen-lockfile");
		const importLine = (await callLines())[0] ?? "";
		expect(importLine).not.toContain("--no-runtime");
		expect(importLine).toContain("--config.runtime=false");
		expect(importLine).toContain("--ignore-pnpmfile");
	});

	it("passes the pinned registry to import and install", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		await installNodeRoot(
			{ dir: ".", kind: "npm", skipped: null },
			{
				worktree: fx.worktree,
				layout: fx.layout,
				env: fx.env,
				pnpmBin: fx.shim,
				registry: "https://registry.example/",
			},
		);
		for (const line of await callLines()) {
			expect(line).toContain("--registry https://registry.example/");
		}
	});

	it("imports yarn v1 lockfiles too", async () => {
		await writeProject(".", { "yarn.lock": "# yarn lockfile v1\n" });
		await run({ dir: ".", kind: "yarn1", skipped: null });
		const verbs = (await callLines()).map(
			(l) => (l.split("|")[1] ?? "").split(" ")[0],
		);
		expect(verbs).toEqual(["import", "install"]);
	});
});

async function realpathOf(path: string): Promise<string> {
	const { realpath } = await import("node:fs/promises");
	return realpath(path);
}

describe.skipIf(PNPM_BIN === undefined)(
	"installNodeRoot with real pnpm",
	() => {
		async function pnpmProject(): Promise<void> {
			await mkdir(join(fx.worktree, "dep"), { recursive: true });
			await writeFile(
				join(fx.worktree, "dep", "package.json"),
				JSON.stringify({ name: "dep", version: "1.0.0" }),
			);
			await writeFile(
				join(fx.worktree, "package.json"),
				JSON.stringify({
					name: "app",
					version: "1.0.0",
					dependencies: { dep: "file:./dep" },
				}),
			);
		}

		it("installs a local dependency into the shared store and is cached afterwards", async () => {
			await pnpmProject();
			await runTool(
				PNPM_BIN as string,
				[
					"install",
					"--lockfile-only",
					"--ignore-scripts",
					"--dir",
					fx.worktree,
				],
				{ cwd: fx.layout.tmpDir, env: fx.env },
			);
			const first = await run(
				{ dir: ".", kind: "pnpm", skipped: null },
				PNPM_BIN,
			);
			expect(first.status).toBe("installed");
			await expect(
				stat(join(fx.worktree, "node_modules", ".pnpm")),
			).resolves.toBeDefined();
			await expect(
				stat(join(fx.worktree, "node_modules", "dep", "package.json")),
			).resolves.toBeDefined();
			const second = await run(
				{ dir: ".", kind: "pnpm", skipped: null },
				PNPM_BIN,
			);
			expect(second.status).toBe("cached");
		});

		it("fails an out-of-date frozen lockfile and leaves no marker", async () => {
			await pnpmProject();
			await writeFile(
				join(fx.worktree, "pnpm-lock.yaml"),
				"lockfileVersion: '9.0'\n",
			);
			const result = await run(
				{ dir: ".", kind: "pnpm", skipped: null },
				PNPM_BIN,
			);
			expect(result.status).toBe("failed");
			await expect(
				stat(join(fx.worktree, "node_modules", ".bot-nodekey")),
			).rejects.toMatchObject({ code: "ENOENT" });
		});

		it("imports package-lock.json and installs", async () => {
			await pnpmProject();
			await writeFile(
				join(fx.worktree, "package-lock.json"),
				JSON.stringify({
					name: "app",
					version: "1.0.0",
					lockfileVersion: 3,
					requires: true,
					packages: {
						"": {
							name: "app",
							version: "1.0.0",
							dependencies: { dep: "file:./dep" },
						},
						dep: { version: "1.0.0" },
						"node_modules/dep": { resolved: "dep", link: true },
					},
				}),
			);
			const result = await run(
				{ dir: ".", kind: "npm", skipped: null },
				PNPM_BIN,
			);
			expect(result).toMatchObject({ status: "installed" });
			await expect(
				stat(join(fx.worktree, "node_modules", "dep", "package.json")),
			).resolves.toBeDefined();
		});
	},
);
