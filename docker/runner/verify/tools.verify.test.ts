import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_VERSIONS } from "../../../src/materialize/tool-versions.js";
import { inspectImage, runDocker, runnerImage } from "./docker.js";

const image = runnerImage();
const PYTHON_ROOT = "/opt/ai-review-bot/python";

function upstream(packageVersion: string): string {
	return packageVersion.split(/[-+]/)[0] as string;
}

function bash(script: string, env?: Record<string, string>) {
	return runDocker(image, ["/bin/bash", "-c", script], { env });
}

describe("runner image tools", () => {
	it("image architecture is amd64", async () => {
		const inspected = await inspectImage(image);
		expect(`${inspected.Os}/${inspected.Architecture}`).toBe("linux/amd64");
	});

	it("reports each pinned tool version", async () => {
		const result = await bash(
			"git --version; rg --version | head -1; pnpm --version; uv --version; node --version; timeout --version | head -1",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		const [git, rg, pnpm, uv, node, timeout] = result.stdout.trim().split("\n");
		expect(git).toBe(`git version ${TOOL_VERSIONS.git.version}`);
		expect(rg).toBe(`ripgrep ${upstream(TOOL_VERSIONS.ripgrep)}`);
		expect(pnpm).toBe(TOOL_VERSIONS.pnpm);
		expect(uv?.split(" ")[1]).toBe(TOOL_VERSIONS.uv);
		expect(node).toBe(`v${TOOL_VERSIONS.node}`);
		expect(timeout).toBe(
			`timeout (GNU coreutils) ${upstream(TOOL_VERSIONS.coreutils)}`,
		);
	});

	it.each(
		Object.entries(TOOL_VERSIONS.python),
	)("provides CPython %s at %s under the opt tree", async (minor, patch) => {
		const result = await bash(
			`p=$(uv python find ${minor}); echo "$p"; "$p" -c 'import platform; print(platform.python_version())'`,
			{
				UV_PYTHON_DOWNLOADS: "never",
				UV_PYTHON_INSTALL_DIR: PYTHON_ROOT,
			},
		);
		expect(result.exitCode, result.stderr).toBe(0);
		const [path, version] = result.stdout.trim().split("\n");
		expect(path?.startsWith(PYTHON_ROOT)).toBe(true);
		expect(version).toBe(patch);
	});

	it("git is at least 2.49", async () => {
		const result = await bash("git --version");
		const [major, minor] = result.stdout
			.replace("git version ", "")
			.split(".")
			.map(Number) as [number, number];
		expect(major > 2 || (major === 2 && minor >= 49)).toBe(true);
	});

	it("bash resolves at /bin/bash", async () => {
		const result = await runDocker(image, ["/bin/bash", "-c", "echo ok"]);
		expect(result.stdout.trim()).toBe("ok");
	});

	it("opt tree is root-owned and not world-writable", async () => {
		const result = await bash(
			"test -d /opt/ai-review-bot && find /opt/ai-review-bot ! -type l \\( ! -user root -o -perm -0002 \\) -print",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("cannot reach the network", async () => {
		const result = await bash("git ls-remote https://github.com/git/git");
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toMatch(/resolve host|unable to access/i);
	});

	it("has no ENTRYPOINT dependency", async () => {
		const inspected = await inspectImage(image);
		expect(inspected.Config.Entrypoint ?? []).toEqual([]);
	});
});

describe("runner image serena", () => {
	const HOME = "/opt/ai-review-bot/serena-home";
	const TS_LS = `${HOME}/language_servers/static/TypeScriptLanguageServer/ts-lsp/node_modules`;
	const verifyDir = import.meta.dirname;
	const renderedConfig = () =>
		readFileSync(path.resolve(verifyDir, "../serena-config.yml"), "utf8")
			.replace("@TYPESCRIPT_VERSION@", TOOL_VERSIONS.typescript)
			.replace(
				"@TYPESCRIPT_LANGUAGE_SERVER_VERSION@",
				TOOL_VERSIONS.typescriptLanguageServer,
			);
	const sampleDir = path.resolve(verifyDir, "../sample");

	it("serena home holds the bot config with an empty trusted_project_path_patterns", async () => {
		const result = await bash(`cat ${HOME}/serena_config.yml`);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/^trusted_project_path_patterns: \[\]$/m);
		expect(result.stdout).toMatch(/^web_dashboard: false$/m);
		expect(result.stdout).toMatch(/^web_dashboard_open_on_launch: false$/m);
		expect(result.stdout).toMatch(/^gui_log_window: false$/m);
		expect(result.stdout).not.toContain("auth_secret");
		expect(result.stdout).toBe(renderedConfig());
	});

	it("serena home has the pinned language servers at fixed paths", async () => {
		const result = await bash(
			`/opt/ai-review-bot/pyright/node_modules/.bin/pyright --version; ${TS_LS}/.bin/typescript-language-server --version; node -p 'require("${TS_LS}/typescript/package.json").version'; /opt/ai-review-bot/serena/bin/serena --version`,
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim().split("\n")).toEqual([
			`pyright ${TOOL_VERSIONS.pyright}`,
			TOOL_VERSIONS.typescriptLanguageServer,
			TOOL_VERSIONS.typescript,
			`Serena ${TOOL_VERSIONS.serena}`,
		]);
	});

	it.each([
		["greet_python", "src/sample_pkg/greeter.py"],
		["greetTypescript", "src/greeter.ts"],
	])("serena finds %s with an empty uv cache and no network", async (symbol, file) => {
		const result = await runDocker(
			image,
			[
				"/bin/bash",
				"-c",
				`set -e; cp -r /sample-src /tmp/sample; mkdir /tmp/sample/.serena /tmp/uv-cache; cp /tmp/sample/serena-project.yml /tmp/sample/.serena/project.yml; cp -r ${HOME} /tmp/home; /opt/ai-review-bot/serena/bin/python /verify/find_symbol.py /opt/ai-review-bot/serena/bin/serena /tmp/sample ${symbol}`,
			],
			{
				mounts: [`${verifyDir}:/verify:ro`, `${sampleDir}:/sample-src:ro`],
				env: {
					SERENA_HOME: "/tmp/home",
					UV_CACHE_DIR: "/tmp/uv-cache",
					UV_PYTHON_DOWNLOADS: "never",
					UV_PYTHON_INSTALL_DIR: PYTHON_ROOT,
				},
			},
		);
		expect(result.exitCode, result.stderr).toBe(0);
		const found = JSON.parse(result.stdout.trim().split("\n").at(-1) as string);
		expect(found.result).toContain(`"name_path": "${symbol}"`);
		expect(found.result).toContain(file);
	});
});
