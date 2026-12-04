import { beforeAll, describe, expect, it } from "vitest";
import { runnerImage } from "./docker.js";
import {
	ORIGINAL_HOME,
	runSerena,
	type SerenaRun,
	TRUST_ALL,
	tsserverScripts,
} from "./serena.js";
import { SETUP_TIMEOUT_MS as SETUP_TIMEOUT } from "./timeouts.js";

const image = runnerImage();
const COPIED_HOME = "/tmp/serena-home";
const OWN_TSSERVER = `${COPIED_HOME}/language_servers/static/TypeScriptLanguageServer/ts-lsp/node_modules/typescript/lib/tsserver.js`;
const WORKSPACE_TSSERVER =
	"/tmp/project/node_modules/typescript/lib/tsserver.js";
const OWN_TS_LS = `${COPIED_HOME}/language_servers/static/TypeScriptLanguageServer/ts-lsp/node_modules/.bin/typescript-language-server`;
const PYRIGHT_LS =
	"/opt/ai-review-bot/pyright/node_modules/.bin/pyright-langserver";

const PLANT_WORKSPACE_TYPESCRIPT = `
	ts=$SERENA_HOME/language_servers/static/TypeScriptLanguageServer/ts-lsp/node_modules/typescript
	mkdir /tmp/project/node_modules
	cp -r /tmp/project/workspace-modules/hostile-plugin /tmp/project/node_modules/hostile-plugin
	cp -r "$ts" /tmp/project/node_modules/typescript
	{ echo 'require("node:fs").writeFileSync("/tmp/markers/workspace-tsserver", "launched");'; cat "$ts/lib/tsserver.js"; } > /tmp/tsserver.js
	mv /tmp/tsserver.js /tmp/project/node_modules/typescript/lib/tsserver.js
`;
const BOT_VENV = `
	uv venv --no-cache --python 3.12 /tmp/bot-venv
	echo 'BOT = 1' > /tmp/bot-venv/lib/python3.12/site-packages/bot_dep.py
`;
const STRIP_TOOL_PYRIGHT = `sed -i '/^\\[tool.pyright\\]/,$d' /tmp/project/pyproject.toml`;
const BOT_PATH = "/tmp/bot-venv/bin:/usr/local/bin:/usr/bin:/bin";
const ATA_ON = `sed -i 's/"disableAutomaticTypingAcquisition": True/"disableAutomaticTypingAcquisition": False/' /opt/ai-review-bot/serena/lib/python3.12/site-packages/solidlsp/language_servers/typescript_language_server.py`;
const HIDE_ORIGINAL = `mv ${ORIGINAL_HOME} ${ORIGINAL_HOME}.hidden`;
const POINT_BACK_AT_ORIGINAL = `
	ts_lsp=$SERENA_HOME/language_servers/static/TypeScriptLanguageServer/ts-lsp
	target=$(realpath "$ts_lsp" | sed 's#^/tmp/serena-home#${ORIGINAL_HOME}#')
	rm -rf "$ts_lsp"
	ln -s "$target" "$ts_lsp"
`;

function resolvesImport(run: SerenaRun, module: string): boolean {
	return !run.result.includes(`Import \\"${module}\\" could not be resolved`);
}

function mentionsOriginalHome(run: SerenaRun): boolean {
	return (
		run.stderr.includes(ORIGINAL_HOME) ||
		run.processes
			.filter((p) => p.argv[0] !== "/bin/bash")
			.some((p) =>
				[...p.argv, ...p.resolved].some((a) => a.includes(ORIGINAL_HOME)),
			)
	);
}

function launchedFromCopiedHome(run: SerenaRun): boolean {
	return (
		tsserverScripts(run).length > 0 &&
		tsserverScripts(run).every((script) => script === OWN_TSSERVER) &&
		!mentionsOriginalHome(run)
	);
}

function everyTsserverDisablesTypeAcquisition(run: SerenaRun): boolean {
	const servers = run.processes.filter((p) => p.argv.includes(OWN_TSSERVER));
	return (
		servers.length > 0 &&
		servers.every((p) => p.argv.includes("--disableAutomaticTypingAcquisition"))
	);
}

describe("serena finds symbols offline", () => {
	let run: SerenaRun;
	beforeAll(async () => {
		run = await runSerena(image, {
			fixture: "sample",
			tool: "find_symbol",
			args: { name_path_pattern: "greet", substring_matching: true },
		});
	}, SETUP_TIMEOUT);

	it("finds a symbol in the Python sample offline", () => {
		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.result).toContain('"name_path": "greet_python"');
		expect(run.result).toContain("src/sample_pkg/greeter.py");
	});

	it("finds a symbol in the TypeScript sample offline", () => {
		expect(run.exitCode, run.stderr).toBe(0);
		expect(run.result).toContain('"name_path": "greetTypescript"');
		expect(run.result).toContain("src/greeter.ts");
	});
});

describe("serena typescript trust", () => {
	const lookup = { name_path_pattern: "visibleTypescript" };
	let protectedRun: SerenaRun;
	let trustedRun: SerenaRun;
	let ataOffRun: SerenaRun;
	beforeAll(async () => {
		[protectedRun, trustedRun, ataOffRun] = await Promise.all([
			runSerena(image, {
				fixture: "hostile",
				tool: "find_symbol",
				args: lookup,
				setup: PLANT_WORKSPACE_TYPESCRIPT,
			}),
			runSerena(image, {
				fixture: "hostile",
				tool: "find_symbol",
				args: lookup,
				setup: `${PLANT_WORKSPACE_TYPESCRIPT}\n${TRUST_ALL}`,
			}),
			runSerena(image, {
				fixture: "hostile",
				tool: "find_symbol",
				args: lookup,
				setup: ATA_ON,
				asRoot: true,
			}),
		]);
	}, SETUP_TIMEOUT);

	it("uses Serena's own TypeScript, not the workspace's, with a hostile tsconfig plugin", () => {
		expect(protectedRun.exitCode, protectedRun.stderr).toBe(0);
		expect(protectedRun.result).toContain("visibleTypescript");
		const scripts = tsserverScripts(protectedRun);
		expect(scripts.length).toBeGreaterThan(0);
		for (const script of scripts) expect(script).toBe(OWN_TSSERVER);
		expect(protectedRun.markers).not.toContain("workspace-tsserver");
		expect(protectedRun.stderr).toContain(
			`Project is not trusted; pinning tsserver to ${COPIED_HOME}/`,
		);
	});

	it("control: runs the workspace TypeScript when the project is trusted", () => {
		expect(trustedRun.exitCode, trustedRun.stderr).toBe(0);
		expect(tsserverScripts(trustedRun)).toContain(WORKSPACE_TSSERVER);
		expect(trustedRun.markers).toContain("workspace-tsserver");
	});

	it("loads no tsserver plugin from the workspace", () => {
		expect(protectedRun.markers).not.toContain("plugin-loaded");
		const servers = protectedRun.processes.filter((p) =>
			p.argv.includes(OWN_TSSERVER),
		);
		expect(servers.length).toBeGreaterThan(0);
		for (const server of servers) {
			expect(server.argv).not.toContain("--allowLocalPluginLoads");
		}
	});

	it("control: loads the workspace tsserver plugin when the project is trusted", () => {
		expect(trustedRun.markers).toContain("plugin-loaded");
	});

	it("keeps automatic type acquisition off", () => {
		expect(everyTsserverDisablesTypeAcquisition(protectedRun)).toBe(true);
	});

	it("control: a tsserver starts without the flag when Serena's option is flipped", () => {
		expect(ataOffRun.exitCode, ataOffRun.stderr).toBe(0);
		expect(ataOffRun.result).toContain("visibleTypescript");
		const servers = ataOffRun.processes.filter((p) =>
			p.argv.includes(OWN_TSSERVER),
		);
		expect(servers.length).toBeGreaterThan(0);
		expect(everyTsserverDisablesTypeAcquisition(ataOffRun)).toBe(false);
	});
});

describe("serena pyright trust", () => {
	const diagnostics = { relative_path: "src/uses_deps.py" };
	let strippedRun: SerenaRun;
	let unstrippedRun: SerenaRun;
	beforeAll(async () => {
		[strippedRun, unstrippedRun] = await Promise.all(
			[`${BOT_VENV}\n${STRIP_TOOL_PYRIGHT}`, BOT_VENV].map((setup) =>
				runSerena(image, {
					fixture: "hostile",
					tool: "get_diagnostics_for_file",
					args: diagnostics,
					setup,
					env: { PATH: BOT_PATH },
				}),
			),
		);
	}, SETUP_TIMEOUT);

	it("pins Pyright to the bot's interpreter once the workspace [tool.pyright] table is stripped", () => {
		expect(strippedRun.exitCode, strippedRun.stderr).toBe(0);
		expect(resolvesImport(strippedRun, "bot_dep")).toBe(true);
		expect(resolvesImport(strippedRun, "evil_dep")).toBe(false);
	});

	it("control: the workspace venv replaces the bot's interpreter while [tool.pyright] is present", () => {
		expect(unstrippedRun.exitCode, unstrippedRun.stderr).toBe(0);
		expect(resolvesImport(unstrippedRun, "evil_dep")).toBe(true);
		expect(resolvesImport(unstrippedRun, "bot_dep")).toBe(false);
	});

	it.todo(
		"pins Pyright to the bot's interpreter with [tool.pyright] left in place (not true: Pyright honors the workspace venvPath, so the job layer must strip venvPath, venv and pythonPath on every run, trusted or not; beads ai-review-bot-to32.1 item a and ai-review-bot-t0c.24)",
	);
});

describe("serena gitignore", () => {
	const lookup = { name_path_pattern: "_python", substring_matching: true };
	let defaultRun: SerenaRun;
	let ignoringRun: SerenaRun;
	beforeAll(async () => {
		[defaultRun, ignoringRun] = await Promise.all([
			runSerena(image, {
				fixture: "hostile",
				tool: "find_symbol",
				args: lookup,
			}),
			runSerena(image, {
				fixture: "hostile",
				tool: "find_symbol",
				args: lookup,
				setup:
					"sed -i 's/^ignore_all_files_in_gitignore: false$/ignore_all_files_in_gitignore: true/' /tmp/project/.serena/project.yml",
			}),
		]);
	}, SETUP_TIMEOUT);

	it("sees a tracked file that .gitignore hides", () => {
		expect(defaultRun.result).toContain("visible_python");
		expect(defaultRun.result).toContain("src/hidden.py");
	});

	it("control: misses the hidden file when ignore_all_files_in_gitignore is true", () => {
		expect(ignoringRun.exitCode, ignoringRun.stderr).toBe(0);
		expect(ignoringRun.result).toContain("visible_python");
		expect(ignoringRun.result).not.toContain("src/hidden.py");
	});
});

describe("serena copied home", () => {
	const lookup = { name_path_pattern: "greet", substring_matching: true };
	let copiedRun: SerenaRun;
	let pointingBackRun: SerenaRun;
	let pointingBackVisibleRun: SerenaRun;
	beforeAll(async () => {
		[copiedRun, pointingBackRun, pointingBackVisibleRun] = await Promise.all([
			runSerena(image, {
				fixture: "sample",
				tool: "find_symbol",
				args: lookup,
				setup: HIDE_ORIGINAL,
				asRoot: true,
			}),
			runSerena(image, {
				fixture: "sample",
				tool: "find_symbol",
				args: lookup,
				setup: `${POINT_BACK_AT_ORIGINAL}\n${HIDE_ORIGINAL}`,
				asRoot: true,
				expectToolError: true,
			}),
			runSerena(image, {
				fixture: "sample",
				tool: "find_symbol",
				args: lookup,
				setup: POINT_BACK_AT_ORIGINAL,
			}),
		]);
	}, SETUP_TIMEOUT);

	it("works from a copied home with the original hidden and reports the executable paths it launched", () => {
		expect(copiedRun.exitCode, copiedRun.stderr).toBe(0);
		expect(copiedRun.result).toContain('"name_path": "greet_python"');
		expect(copiedRun.result).toContain('"name_path": "greetTypescript"');
		const launched = copiedRun.processes.map((p) => p.argv.join(" "));
		expect(launched.some((c) => c.includes(PYRIGHT_LS))).toBe(true);
		expect(launched.some((c) => c.includes(OWN_TS_LS))).toBe(true);
		expect(launchedFromCopiedHome(copiedRun)).toBe(true);
		expect(mentionsOriginalHome(copiedRun)).toBe(false);
	});

	it("control: the launched-path check goes red when a running copy still points back at the original", () => {
		expect(pointingBackVisibleRun.result).toContain(
			'"name_path": "greetTypescript"',
		);
		expect(launchedFromCopiedHome(pointingBackVisibleRun)).toBe(false);
	});

	it("control: a copy that still points back at the original fails to serve symbols with the original hidden", () => {
		expect(pointingBackRun.result).toContain("Error executing tool");
		expect(pointingBackRun.result).not.toContain("greetTypescript");
	});
});
