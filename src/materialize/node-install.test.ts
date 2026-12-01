import {
	chmod,
	lstat,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	realpath,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildEnv } from "./env.js";
import {
	DEPS_DONE_PHASE,
	installNodeRoot,
	pnpmInstallArgs,
} from "./node-install.js";
import { layoutFor } from "./paths.js";
import { runTool } from "./run-tool.js";

const PNPM_BIN = process.env.PNPM_BIN;
const REAL_PNPM_TIMEOUT_MS = 120_000;

if (process.env.REQUIRE_PNPM_BIN === "1" && PNPM_BIN === undefined) {
	throw new Error("PNPM_BIN is required when REQUIRE_PNPM_BIN=1");
}

interface Fixture {
	base: string;
	worktree: string;
	layout: ReturnType<typeof layoutFor>;
	env: Record<string, string>;
	shim: string;
	calls: string;
}

interface Call {
	cwd: string;
	argv: string[];
}

let fx: Fixture;

async function makeFixture(): Promise<Fixture> {
	const base = await realpath(await mkdtemp(join(tmpdir(), "node-install-")));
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
		[
			"#!/bin/sh",
			`printf '@@@ %s\\n' "$(pwd -P)" >> "${calls}"`,
			`printf '%s\\n' "$@" >> "${calls}"`,
			`verb="$1"`,
			`[ -f "${base}/stderr" ] && cat "${base}/stderr" >&2`,
			`[ -f "${base}/sleep-$verb" ] && sleep "$(cat "${base}/sleep-$verb")"`,
			`code="$(cat "${base}/exit-$verb" 2>/dev/null || cat "${base}/exit-code" 2>/dev/null || echo 0)"`,
			`if [ "$code" = 0 ]; then`,
			`  while [ $# -gt 0 ]; do`,
			`    if [ "$1" = --dir ]; then mkdir -p "$2/node_modules"; fi`,
			"    shift",
			"  done",
			"fi",
			`exit "$code"`,
			"",
		].join("\n"),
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

async function calls(): Promise<Call[]> {
	let text: string;
	try {
		text = await readFile(fx.calls, "utf8");
	} catch {
		return [];
	}
	const out: Call[] = [];
	for (const line of text.split("\n").filter(Boolean)) {
		if (line.startsWith("@@@ ")) {
			out.push({ cwd: line.slice(4), argv: [] });
		} else {
			out.at(-1)?.argv.push(line);
		}
	}
	return out;
}

const verbs = async () => (await calls()).map((c) => c.argv[0]);

const control = (name: string, value: string | number) =>
	writeFile(join(fx.base, name), `${value}`);

async function writeProject(
	dir: string,
	files: Record<string, string>,
): Promise<void> {
	await mkdir(join(fx.worktree, dir), { recursive: true });
	for (const [name, text] of Object.entries(files)) {
		await writeFile(join(fx.worktree, dir, name), text);
	}
}

const PNPM_ROOT = { dir: ".", kind: "pnpm", skipped: null } as const;
const NPM_ROOT = { dir: ".", kind: "npm", skipped: null } as const;

const run = (
	root: Parameters<typeof installNodeRoot>[0],
	extra: Partial<Parameters<typeof installNodeRoot>[1]> = {},
) =>
	installNodeRoot(root, {
		worktree: fx.worktree,
		layout: fx.layout,
		env: fx.env,
		pnpmBin: fx.shim,
		...extra,
	});

const markerFiles = () => readdir(join(fx.layout.root, "node-keys"));

beforeEach(async () => {
	fx = await makeFixture();
});

afterEach(async () => {
	await rm(fx.base, { recursive: true, force: true });
});

describe("pnpmInstallArgs", () => {
	it("is the pinned hardened argv", () => {
		expect(
			pnpmInstallArgs({
				root: "/r",
				storeDir: "/s/pnpm-store",
				cacheDir: "/s/pnpm-cache",
			}),
		).toEqual([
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
			"--config.virtual-store-dir=/r/node_modules/.pnpm",
			"--config.modules-dir=node_modules",
			"--config.cache-dir=/s/pnpm-cache",
			"--config.lockfile-dir=/r",
			"--no-runtime",
		]);
	});

	it("drops --frozen-lockfile only when importing", () => {
		const args = pnpmInstallArgs({
			root: "/r",
			storeDir: "/s",
			cacheDir: "/c",
			import: true,
		});
		expect(args).not.toContain("--frozen-lockfile");
		expect(args).toContain("--ignore-scripts");
		expect(args).toContain("--ignore-pnpmfile");
	});

	it("pins the registry on the command line when given", () => {
		const args = pnpmInstallArgs({
			root: "/r",
			storeDir: "/s",
			cacheDir: "/c",
			registry: "https://registry.example/",
		});
		expect(args.slice(-2)).toEqual(["--registry", "https://registry.example/"]);
	});

	it("never uses --runtime-on-fail", () => {
		expect(
			pnpmInstallArgs({ root: "/r", storeDir: "/s", cacheDir: "/c" }).join(" "),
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
		).toEqual({ status: "skipped", reason: "yarn-berry" });
		expect(await run({ dir: ".", kind: "npm", skipped: "bun" })).toEqual({
			status: "skipped",
			reason: "bun",
		});
		expect(await calls()).toEqual([]);
	});

	it("installs once, keeps the marker outside the worktree, then reports cached without spawning", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock-v1" });
		const first = await run(PNPM_ROOT);
		if (first.status !== "installed") throw new Error(JSON.stringify(first));
		expect(first.nodekey).toMatch(/^[0-9a-f]{16}$/);
		const [markerName] = await markerFiles();
		expect(markerName).toMatch(/^[0-9a-f]{32}$/);
		expect(
			await readFile(
				join(fx.layout.root, "node-keys", markerName ?? ""),
				"utf8",
			),
		).toBe(first.nodekey);
		await expect(
			stat(join(fx.worktree, "node_modules", ".bot-nodekey")),
		).rejects.toMatchObject({ code: "ENOENT" });
		expect(await run(PNPM_ROOT)).toEqual({
			status: "cached",
			nodekey: first.nodekey,
		});
		expect(await calls()).toHaveLength(1);
	});

	it("leaves no temp marker behind after a successful install", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await run(PNPM_ROOT);
		expect(await markerFiles()).toHaveLength(1);
	});

	it("does not report cached for a marker forged inside the worktree", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		const first = await run(PNPM_ROOT);
		if (first.status !== "installed") throw new Error(JSON.stringify(first));
		await rm(join(fx.layout.root, "node-keys"), { recursive: true });
		await rm(join(fx.worktree, "node_modules"), { recursive: true });
		await mkdir(join(fx.worktree, "node_modules"));
		await writeFile(
			join(fx.worktree, "node_modules", ".bot-nodekey"),
			first.nodekey,
		);
		const second = await run(PNPM_ROOT);
		expect(second.status).toBe("installed");
		expect(await calls()).toHaveLength(2);
	});

	it("does not report cached when node_modules is gone", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await run(PNPM_ROOT);
		await rm(join(fx.worktree, "node_modules"), { recursive: true });
		expect((await run(PNPM_ROOT)).status).toBe("installed");
		expect(await calls()).toHaveLength(2);
	});

	it("does not report cached when node_modules is a symlink", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await run(PNPM_ROOT);
		await rm(join(fx.worktree, "node_modules"), { recursive: true });
		await mkdir(join(fx.base, "elsewhere"));
		await symlink(
			join(fx.base, "elsewhere"),
			join(fx.worktree, "node_modules"),
		);
		expect((await lstat(join(fx.worktree, "node_modules"))).isDirectory()).toBe(
			false,
		);
		expect((await run(PNPM_ROOT)).status).toBe("installed");
	});

	it("gives each root of one worktree its own marker", async () => {
		await writeProject("a", { "pnpm-lock.yaml": "lock" });
		await writeProject("b", { "pnpm-lock.yaml": "lock" });
		await run({ dir: "a", kind: "pnpm", skipped: null });
		await run({ dir: "b", kind: "pnpm", skipped: null });
		expect(await markerFiles()).toHaveLength(2);
	});

	it("spawns from a neutral cwd under the layout tmp dir with the production argv", async () => {
		await writeProject("app", { "pnpm-lock.yaml": "lock" });
		await run({ dir: "app", kind: "pnpm", skipped: null });
		const all = await calls();
		expect(all).toHaveLength(1);
		expect(all[0]).toEqual({
			cwd: await realpath(fx.layout.tmpDir),
			argv: pnpmInstallArgs({
				root: join(fx.worktree, "app"),
				storeDir: join(fx.layout.root, "pnpm-store"),
				cacheDir: join(fx.layout.root, "pnpm-cache"),
			}),
		});
	});

	it("changes the nodekey when the lockfile changes", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock-v1" });
		const a = await run(PNPM_ROOT);
		await writeProject(".", { "pnpm-lock.yaml": "lock-v2" });
		const b = await run(PNPM_ROOT);
		expect(b.status).toBe("installed");
		expect(b).not.toEqual(a);
		expect(await calls()).toHaveLength(2);
	});

	it("re-runs the install when package.json changes under an identical lockfile", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock", "package.json": "{}" });
		const a = await run(PNPM_ROOT);
		expect((await run(PNPM_ROOT)).status).toBe("cached");
		await writeProject(".", { "package.json": '{"name":"x"}' });
		const b = await run(PNPM_ROOT);
		expect(b.status).toBe("installed");
		expect(b).not.toEqual(a);
		expect(await calls()).toHaveLength(2);
	});

	it("re-runs the install when pnpm-workspace.yaml appears or changes", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock", "package.json": "{}" });
		await run(PNPM_ROOT);
		await writeProject(".", { "pnpm-workspace.yaml": "packages: []\n" });
		expect((await run(PNPM_ROOT)).status).toBe("installed");
		await writeProject(".", { "pnpm-workspace.yaml": "packages: ['a']\n" });
		expect((await run(PNPM_ROOT)).status).toBe("installed");
	});

	it("removes a stale marker and reports lockfile-missing when the lockfile is gone", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await run(PNPM_ROOT);
		expect(await markerFiles()).toHaveLength(1);
		await rm(join(fx.worktree, "pnpm-lock.yaml"));
		expect(await run(PNPM_ROOT)).toEqual({
			status: "failed",
			reason: "lockfile-missing",
		});
		expect(await markerFiles()).toEqual([]);
	});

	it("distinguishes a missing package.json from an empty one in the nodekey", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		const missing = await run(PNPM_ROOT);
		await writeProject(".", { "package.json": "" });
		const empty = await run(PNPM_ROOT);
		if (missing.status !== "installed" || empty.status !== "installed") {
			throw new Error(JSON.stringify({ missing, empty }));
		}
		expect(empty.nodekey).not.toBe(missing.nodekey);
	});

	it("changes the nodekey when the registry changes", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		const a = await run(PNPM_ROOT, { registry: "https://one.example/" });
		const b = await run(PNPM_ROOT, { registry: "https://two.example/" });
		if (a.status !== "installed" || b.status !== "installed") {
			throw new Error(JSON.stringify({ a, b }));
		}
		expect(b.nodekey).not.toBe(a.nodekey);
		expect(await calls()).toHaveLength(2);
	});

	it("changes the nodekey with the root kind for identical lockfile bytes", async () => {
		await writeProject(".", {
			"package-lock.json": "same",
			"yarn.lock": "same",
		});
		const npm = await run(NPM_ROOT);
		const yarn = await run({ dir: ".", kind: "yarn1", skipped: null });
		if (npm.status !== "installed" || yarn.status !== "installed") {
			throw new Error(JSON.stringify({ npm, yarn }));
		}
		expect(yarn.nodekey).not.toBe(npm.nodekey);
	});

	it("removes a stale marker and reports the install phase and last stderr line on a nonzero exit", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock-v1" });
		await run(PNPM_ROOT);
		await writeProject(".", { "pnpm-lock.yaml": "lock-v2" });
		await control("exit-code", 1);
		await control("stderr", "noise\nERR_PNPM_BOOM something broke\n");
		expect(await run(PNPM_ROOT)).toEqual({
			status: "failed",
			reason: "pnpm-install-failed: ERR_PNPM_BOOM something broke",
		});
		expect(await markerFiles()).toEqual([]);
	});

	it("strips control characters and backticks from the stderr tail and caps it at 200 chars", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await control("exit-code", 1);
		await control(
			"stderr",
			`\u001b[31mbad \`rm -rf\` \u0007ring${"x".repeat(400)}\n`,
		);
		const result = await run(PNPM_ROOT);
		if (result.status !== "failed") throw new Error(JSON.stringify(result));
		const tail = result.reason.slice("pnpm-install-failed: ".length);
		expect(result.reason.startsWith("pnpm-install-failed: ")).toBe(true);
		expect(tail).toHaveLength(200);
		expect(tail.startsWith("[31mbad rm -rf ring")).toBe(true);
	});

	it("strips bidi overrides, zero-width and line-separator characters from the stderr tail", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await control("exit-code", 1);
		await control("stderr", "evil\u202Efdp.exe\u200Bhidden\u2028two\u2029\n");
		expect(await run(PNPM_ROOT)).toEqual({
			status: "failed",
			reason: "pnpm-install-failed: evilfdp.exehiddentwo",
		});
	});

	it("prefers the last ERR_PNPM line over a trailing hint line", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await control("exit-code", 1);
		await control(
			"stderr",
			"ERR_PNPM_FIRST early\nERR_PNPM_LAST the cause\nhint: try pnpm install again\n",
		);
		expect(await run(PNPM_ROOT)).toEqual({
			status: "failed",
			reason: "pnpm-install-failed: ERR_PNPM_LAST the cause",
		});
	});

	it("pins lockfile-dir to the root on both import and install", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		await run(NPM_ROOT);
		for (const call of await calls()) {
			expect(call.argv).toContain(
				`--config.lockfile-dir=${await realpath(fx.worktree)}`,
			);
		}
	});

	it("returns failed when the pnpm binary is missing", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		expect(
			await run(PNPM_ROOT, { pnpmBin: join(fx.base, "no-such-pnpm") }),
		).toEqual({ status: "failed", reason: "pnpm-not-found" });
	});

	it("returns failed when the lockfile is missing", async () => {
		expect(await run(PNPM_ROOT)).toEqual({
			status: "failed",
			reason: "lockfile-missing",
		});
		expect(await calls()).toEqual([]);
	});

	it("runs pnpm import before a non-frozen install for package-lock.json", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		const result = await run(NPM_ROOT);
		expect(result.status).toBe("installed");
		expect(await verbs()).toEqual(["import", "install"]);
		const [imported, installed] = await calls();
		expect(installed?.argv).not.toContain("--frozen-lockfile");
		expect(imported?.argv).not.toContain("--no-runtime");
		expect(imported?.argv).toContain("--config.runtime=false");
		expect(imported?.argv).toContain("--ignore-pnpmfile");
	});

	it("never spawns install when the import fails and names the import phase", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		await control("exit-import", 1);
		await control("stderr", "import exploded\n");
		expect(await run(NPM_ROOT)).toEqual({
			status: "failed",
			reason: "pnpm-import-failed: import exploded",
		});
		expect(await verbs()).toEqual(["import"]);
		expect(await markerFiles()).toEqual([]);
	});

	it("passes the pinned registry to import and install", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		await run(NPM_ROOT, { registry: "https://registry.example/" });
		const all = await calls();
		expect(all).toHaveLength(2);
		for (const call of all) {
			expect(call.argv.slice(-2)).toEqual([
				"--registry",
				"https://registry.example/",
			]);
		}
	});

	it("imports yarn v1 lockfiles too", async () => {
		await writeProject(".", { "yarn.lock": "# yarn lockfile v1\n" });
		await run({ dir: ".", kind: "yarn1", skipped: null });
		expect(await verbs()).toEqual(["import", "install"]);
	});

	it("reports a timeout with the phase when pnpm outlives timeoutMs", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await control("sleep-install", 30);
		expect(await run(PNPM_ROOT, { timeoutMs: 400 })).toEqual({
			status: "failed",
			reason: "pnpm-install-timeout",
		});
		expect(await markerFiles()).toEqual([]);
	});

	it("shares one timeoutMs budget between import and install", async () => {
		await writeProject(".", { "package-lock.json": "{}" });
		await control("sleep-import", 1);
		await control("sleep-install", 3);
		expect(await run(NPM_ROOT, { timeoutMs: 2000 })).toEqual({
			status: "failed",
			reason: "pnpm-install-timeout",
		});
		expect(await verbs()).toEqual(["import", "install"]);
	});

	it.each([
		["pnpm", PNPM_ROOT, "pnpm-install-timeout"],
		["npm", NPM_ROOT, "pnpm-import-timeout"],
	] as const)("fails with the %s root's first phase without spawning when the budget is already spent", async (kind, root, reason) => {
		await writeProject(".", {
			[kind === "pnpm" ? "pnpm-lock.yaml" : "package-lock.json"]: "{}",
		});
		expect(await run(root, { timeoutMs: 0 })).toEqual({
			status: "failed",
			reason,
		});
		expect(await calls()).toEqual([]);
	});

	it("reports an output overflow distinctly from a kill", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await control("stderr", "y".repeat(2000));
		const result = await run(PNPM_ROOT, { maxBuffer: 100 });
		expect(result).toEqual({
			status: "failed",
			reason: "pnpm-install-output-overflow",
		});
	});

	it("returns failed instead of throwing when the lockfile cannot be read", async () => {
		await mkdir(join(fx.worktree, "pnpm-lock.yaml"));
		const result = await run(PNPM_ROOT);
		if (result.status !== "failed") throw new Error(JSON.stringify(result));
		expect(result.reason).toMatch(/^install-error: /);
	});

	it("returns failed instead of throwing when the tmp dir cannot be created", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await rm(fx.layout.tmpDir, { recursive: true });
		await writeFile(fx.layout.tmpDir, "not a directory");
		const result = await run(PNPM_ROOT);
		if (result.status !== "failed") throw new Error(JSON.stringify(result));
		expect(result.reason).toMatch(/^install-error: /);
		expect(await calls()).toEqual([]);
	});

	it("returns failed instead of throwing when the marker dir cannot be created", async () => {
		await writeProject(".", { "pnpm-lock.yaml": "lock" });
		await writeFile(join(fx.layout.root, "node-keys"), "not a directory");
		const result = await run(PNPM_ROOT);
		if (result.status !== "failed") throw new Error(JSON.stringify(result));
		expect(result.reason).toMatch(/^install-error: /);
	});

	it("throws on a relative worktree path", async () => {
		await expect(run(PNPM_ROOT, { worktree: "relative/wt" })).rejects.toThrow(
			/worktree/,
		);
	});
});

describe.skipIf(PNPM_BIN === undefined)(
	"installNodeRoot with real pnpm",
	{ timeout: REAL_PNPM_TIMEOUT_MS },
	() => {
		const pnpmBin = PNPM_BIN ?? "";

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
				pnpmBin,
				[
					"install",
					"--lockfile-only",
					"--ignore-scripts",
					"--dir",
					fx.worktree,
				],
				{ cwd: fx.layout.tmpDir, env: fx.env },
			);
			const first = await run(PNPM_ROOT, { pnpmBin });
			expect(first.status).toBe("installed");
			await expect(
				stat(join(fx.worktree, "node_modules", ".pnpm")),
			).resolves.toBeDefined();
			await expect(
				stat(join(fx.worktree, "node_modules", "dep", "package.json")),
			).resolves.toBeDefined();
			expect((await run(PNPM_ROOT, { pnpmBin })).status).toBe("cached");
		});

		it("fails an out-of-date frozen lockfile with the install phase and leaves no marker", async () => {
			await pnpmProject();
			await writeFile(
				join(fx.worktree, "pnpm-lock.yaml"),
				"lockfileVersion: '9.0'\n",
			);
			const result = await run(PNPM_ROOT, { pnpmBin });
			if (result.status !== "failed") throw new Error(JSON.stringify(result));
			expect(result.reason).toMatch(/^pnpm-install-failed: /);
			expect(result.reason).toMatch(/ERR_PNPM_/);
			expect(result.reason).not.toBe("pnpm-not-found");
			expect(await markerFiles()).toEqual([]);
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
			const result = await run(NPM_ROOT, { pnpmBin });
			expect(result.status).toBe("installed");
			await expect(
				stat(join(fx.worktree, "node_modules", "dep", "package.json")),
			).resolves.toBeDefined();
		});
	},
);
