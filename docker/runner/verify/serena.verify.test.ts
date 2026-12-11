import assert from "node:assert/strict";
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
		const [stripped, unstripped] = await Promise.all(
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
		assert(stripped);
		assert(unstripped);
		strippedRun = stripped;
		unstrippedRun = unstripped;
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

describe("serena pyright narrow strip", () => {
	const STRIP_INTERPRETER_KEYS = `sed -i -E '/^(venvPath|venv|pythonPath) *=/d' /tmp/project/pyproject.toml; echo 'typeCheckingMode = "basic"' >> /tmp/project/pyproject.toml`;
	let run: SerenaRun;
	beforeAll(async () => {
		run = await runSerena(image, {
			fixture: "hostile",
			tool: "get_diagnostics_for_file",
			args: { relative_path: "src/uses_deps.py" },
			setup: `${BOT_VENV}\n${STRIP_INTERPRETER_KEYS}`,
			env: { PATH: BOT_PATH },
		});
	}, SETUP_TIMEOUT);

	it("pins Pyright to the bot's interpreter when only venvPath, venv and pythonPath are removed from [tool.pyright]", () => {
		expect(run.exitCode, run.stderr).toBe(0);
		expect(resolvesImport(run, "bot_dep")).toBe(true);
		expect(resolvesImport(run, "evil_dep")).toBe(false);
	});
});

describe("serena pyright extra paths", () => {
	const PLANT_SERVICE = `
		mkdir -p /tmp/project/svc/src/svcpkg /tmp/project/app
		echo 'X = 1' > /tmp/project/svc/src/svcpkg/__init__.py
		echo 'Y = 1' > /tmp/project/svc/svc_top.py
		printf 'import svcpkg\\nimport svc_top\\n' > /tmp/project/app/use.py
	`;
	const PROJECT_YML_SETTINGS = (key: string) =>
		`printf '%s\\n' 'ls_specific_settings:' '  python:' '    ${key}: [svc, svc/src]' >> /tmp/project/.serena/project.yml`;
	const PYPROJECT_EXTRA_PATHS = `printf '%s\\n' '[tool.pyright]' 'extraPaths = ["svc", "svc/src"]' >> /tmp/project/pyproject.toml`;
	const diagnose = (setup: string) =>
		runSerena(image, {
			fixture: "sample",
			tool: "get_diagnostics_for_file",
			args: { relative_path: "app/use.py" },
			setup: `${PLANT_SERVICE}\n${setup}`,
		});
	let control: SerenaRun;
	let viaPyproject: SerenaRun;
	let viaProjectYml: SerenaRun[];
	beforeAll(async () => {
		[control, viaPyproject, ...viaProjectYml] = await Promise.all([
			diagnose("true"),
			diagnose(PYPROJECT_EXTRA_PATHS),
			...["extra_paths", "extraPaths", "python.analysis.extraPaths"].map(
				(key) => diagnose(PROJECT_YML_SETTINGS(key)),
			),
		]);
	}, SETUP_TIMEOUT);

	it("control: neither service directory resolves without extra paths", () => {
		expect(control.exitCode, control.stderr).toBe(0);
		expect(resolvesImport(control, "svcpkg")).toBe(false);
		expect(resolvesImport(control, "svc_top")).toBe(false);
	});

	it("resolves imports from svc and svc/src when [tool.pyright] extraPaths names them", () => {
		expect(resolvesImport(viaPyproject, "svcpkg")).toBe(true);
		expect(resolvesImport(viaPyproject, "svc_top")).toBe(true);
	});

	it("does not resolve them through ls_specific_settings in project.yml: Serena 2.1.0 has no extra-paths setting", () => {
		for (const run of viaProjectYml) {
			expect(resolvesImport(run, "svcpkg")).toBe(false);
			expect(resolvesImport(run, "svc_top")).toBe(false);
		}
	});
});

describe("serena project.yml keys", () => {
	const RW =
		"sed -i 's/^read_only: true$/read_only: false/' /tmp/project/.serena/project.yml";
	const appendYml = (line: string) =>
		`printf '%s\\n' '${line}' >> /tmp/project/.serena/project.yml`;
	const PLANT_IGNORABLE = [
		"vendored",
		"node_modules/pkg",
		"dist",
		"build",
		"other",
	]
		.map(
			(dir) =>
				`mkdir -p /tmp/project/${dir} && printf 'def ${dir.replace(/\W/g, "_")}_mod_marker():\\n    return 1\\n' > /tmp/project/${dir}/m.py`,
		)
		.join("\n");
	const findMarkers = {
		name_path_pattern: "_mod_marker",
		substring_matching: true,
	};
	const find = (setup: string, context?: string) =>
		runSerena(image, {
			fixture: "sample",
			tool: "find_symbol",
			args: context
				? { name_path_pattern: "greet", substring_matching: true }
				: findMarkers,
			setup,
			...(context === undefined ? {} : { context }),
			expectToolError: true,
		});
	const callTool = (
		tool: string,
		args: Record<string, unknown>,
		setup: string,
	) =>
		runSerena(image, {
			fixture: "sample",
			tool,
			args,
			setup: `${RW}\n${setup}`,
			expectToolError: true,
		});

	it(
		"ignored_paths hides the listed directories and leaves the rest searchable",
		async () => {
			const ignored = await find(
				`${PLANT_IGNORABLE}\n${appendYml("ignored_paths: [vendored, node_modules, .venv, dist, build]")}`,
			);
			const control = await find(PLANT_IGNORABLE);
			expect(ignored.result).toContain("other_mod_marker");
			for (const hidden of ["vendored", "node_modules_pkg", "dist", "build"]) {
				expect(ignored.result).not.toContain(`${hidden}_mod_marker`);
				expect(control.result).toContain(`${hidden}_mod_marker`);
			}
		},
		SETUP_TIMEOUT * 2,
	);

	it(
		"excluded_tools removes the tool from the tool list in a single-project context",
		async () => {
			const control = await find("true", "ide");
			const excluded = await find(
				appendYml("excluded_tools: [find_referencing_symbols]"),
				"ide",
			);
			expect(control.tools).toContain("find_referencing_symbols");
			expect(excluded.tools).not.toContain("find_referencing_symbols");
		},
		SETUP_TIMEOUT * 2,
	);

	it(
		"excluded_tools does not remove the tool from the list in the default desktop-app context",
		async () => {
			const excluded = await find(
				appendYml("excluded_tools: [find_referencing_symbols]"),
			);
			expect(excluded.tools).toContain("find_referencing_symbols");
		},
		SETUP_TIMEOUT,
	);

	it(
		"the shell tool is switched off by read_only: true and runs when it is not",
		async () => {
			const shell = { command: "touch /tmp/markers/shell-ran" };
			const readOnly = await runSerena(image, {
				fixture: "sample",
				tool: "execute_shell_command",
				args: shell,
				expectToolError: true,
			});
			const writable = await callTool("execute_shell_command", shell, "true");
			expect(readOnly.result).toMatch(
				/Tool 'execute_shell_command' is not active/,
			);
			expect(readOnly.markers).not.toContain("shell-ran");
			expect(writable.markers).toContain("shell-ran");
		},
		SETUP_TIMEOUT * 2,
	);

	it(
		"default_modes no-memories and no-onboarding switch the memory and onboarding tools off",
		async () => {
			const memory = { memory_name: "probe", content: "hi" };
			const control = await callTool("write_memory", memory, "true");
			const onboardingControl = await callTool("onboarding", {}, "true");
			const off = await callTool(
				"write_memory",
				memory,
				appendYml("default_modes: [no-memories, no-onboarding]"),
			);
			const onboardingOff = await callTool(
				"onboarding",
				{},
				appendYml("default_modes: [no-memories, no-onboarding]"),
			);
			expect(control.isError).toBe(false);
			expect(off.result).toMatch(/Tool 'write_memory' is not active/);
			expect(onboardingOff.result).toMatch(/Tool 'onboarding' is not active/);
			expect(onboardingControl.result).not.toMatch(/is not active/);
		},
		SETUP_TIMEOUT * 4,
	);
});
