import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_VERSIONS } from "../../../src/materialize/tool-versions.js";
import { inspectImage, runDocker, runnerImage } from "./docker.js";

const image = runnerImage();
const PYTHON_ROOT = "/opt/ai-review-bot/python";
const JOB_USER_HOME = "/home/vercel-sandbox";
const OWNERSHIP_EXCLUSIONS = ["/var/cache/apt/archives/partial", JOB_USER_HOME];

function upstream(packageVersion: string): string {
	return packageVersion.split(/[-+]/)[0] as string;
}

function bash(script: string, env?: Record<string, string>, user?: string) {
	return runDocker(image, ["/bin/bash", "-c", script], { env, user });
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

	it("lists processes with the ps command the sandbox backend runs", async () => {
		const result = await bash("ps -eo pid=,pgid=,lstart=,args=");
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/^\s*\d+\s+\d+\s+\w{3} \w{3}/m);
	});

	it("reports the pinned procps version", async () => {
		const result = await bash("ps --version");
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toContain(
			`procps-ng ${upstream(TOOL_VERSIONS.procps.replace(/^\d+:/, ""))}`,
		);
	});

	it("provides the util-linux commands the launch wrapper needs", async () => {
		const result = await bash(
			"flock --version | head -1; setsid --version | head -1",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		const [flock, setsid] = result.stdout.trim().split("\n");
		const expected = `util-linux ${upstream(TOOL_VERSIONS.utilLinux)}`;
		expect(flock).toContain(expected);
		expect(setsid).toContain(expected);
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
		const [interpreter, version] = result.stdout.trim().split("\n");
		expect(interpreter?.startsWith(PYTHON_ROOT)).toBe(true);
		expect(version).toBe(patch);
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

	it("opt tree is world-readable apart from symlinks", async () => {
		const result = await bash(
			"test -d /opt/ai-review-bot && find /opt/ai-review-bot ! -type l ! -perm -0004 -print",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("runs as the unprivileged vercel-sandbox user by default", async () => {
		const inspected = await inspectImage(image);
		expect(inspected.Config.User).toBe("vercel-sandbox");
		const result = await bash("id -u; id -un; echo $HOME");
		expect(result.stdout.trim().split("\n")).toEqual([
			"1000",
			"vercel-sandbox",
			"/home/vercel-sandbox",
		]);
	});

	it("the default user cannot write into the opt tree but can write to its home", async () => {
		const denied = await bash(
			"touch /opt/ai-review-bot/probe 2>&1; echo rc=$?; touch /opt/ai-review-bot/serena/probe 2>&1; echo rc=$?",
		);
		expect(denied.stdout.match(/rc=(\d+)/g)).toEqual(["rc=1", "rc=1"]);
		const allowed = await bash("touch ~/probe && echo ok");
		expect(allowed.stdout.trim()).toBe("ok");
	});

	it("the default user can write nothing outside its home, /tmp and /var/tmp", async () => {
		const result = await bash(
			"find /opt /usr /etc /bin /sbin /lib /var -xdev -path /var/tmp -prune -o ! -type l -writable -print 2>/dev/null; find / -xdev -perm /6000 -type f -print 2>/dev/null; true",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("has no setuid or setgid files", async () => {
		const result = await bash(
			"find / -xdev -perm /6000 -type f -print 2>/dev/null; true",
			undefined,
			"root",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("ships none of the privilege tools that util-linux and procps bring along", async () => {
		const result = await bash(
			"for p in /usr/bin/su /usr/sbin/runuser /usr/bin/nsenter /usr/bin/unshare /usr/bin/setpriv /usr/sbin/agetty /usr/sbin/sulogin /usr/sbin/sysctl /etc/pam.d; do test -e $p && echo $p; done; true",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("tmp is empty", async () => {
		const result = await bash("ls -A /tmp");
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("harness sanity check: verify runs have no network", async () => {
		const result = await bash("git ls-remote https://github.com/git/git");
		expect(result.exitCode).not.toBe(0);
		expect(result.stderr).toMatch(/resolve host|unable to access/i);
	});

	it("ships a non-empty CA bundle", async () => {
		const result = await bash("test -s /etc/ssl/certs/ca-certificates.crt");
		expect(result.exitCode, result.stderr).toBe(0);
	});

	it("owns every file by root apart from apt's download scratch directory and the job user's home", async () => {
		const result = await bash(
			`find / -xdev ${OWNERSHIP_EXCLUSIONS.map((dir) => `-path ${dir} -prune -o`).join(" ")} ! -type l ! -user root -print`,
			undefined,
			"root",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout.trim()).toBe("");
	});

	it("has no ENTRYPOINT dependency", async () => {
		const inspected = await inspectImage(image);
		expect(inspected.Config.Entrypoint ?? []).toEqual([]);
	});
});

describe("runner image capability drop", () => {
	const SERENA_PYTHON = "/opt/ai-review-bot/serena/bin/python";
	const GRANT_CAPS = path.resolve(import.meta.dirname, "grant_caps.py");
	const PROBE = [
		"id -u",
		'grep -E "^(CapEff|CapPrm|CapBnd|CapAmb|NoNewPrivs):" /proc/self/status',
		"touch /opt/ai-review-bot/probe 2>/dev/null; echo opt=$?",
		"touch /usr/local/bin/probe 2>/dev/null; echo bin=$?",
		"touch /etc/probe 2>/dev/null; echo etc=$?",
		"touch ~/probe 2>/dev/null; echo home=$?",
		"git --version >/dev/null; echo git=$?",
		"pnpm --version >/dev/null; echo pnpm=$?",
	].join("; ");

	function asLiveSandbox(command: string[]) {
		return runDocker(
			image,
			[SERENA_PYTHON, "/verify/grant_caps.py", ...command],
			{
				user: "root",
				dockerArgs: ["--cap-add", "ALL", "--entrypoint", ""],
				mounts: [`${GRANT_CAPS}:/verify/grant_caps.py:ro`],
			},
		);
	}

	it("the harness reproduces a live sandbox: uid 1000 holding capabilities can write under opt", async () => {
		const result = await asLiveSandbox(["/bin/bash", "-c", PROBE]);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toContain("1000\n");
		expect(result.stdout).toMatch(/CapEff:\s+0*[1-9a-f][0-9a-f]*/);
		expect(result.stdout).toContain("opt=0");
		expect(result.stdout).toContain("etc=0");
	});

	it("capdrop leaves no capabilities, denies writes outside home, and keeps git and pnpm working", async () => {
		const result = await asLiveSandbox(["capdrop", "/bin/bash", "-c", PROBE]);
		expect(result.exitCode, result.stderr).toBe(0);
		const lines = result.stdout
			.trim()
			.split("\n")
			.map((line) => line.replace(/\s+/g, " "));
		expect(lines).toEqual([
			"1000",
			"CapPrm: 0000000000000000",
			"CapEff: 0000000000000000",
			"CapBnd: 0000000000000000",
			"CapAmb: 0000000000000000",
			"NoNewPrivs: 1",
			"opt=1",
			"bin=1",
			"etc=1",
			"home=0",
			"git=0",
			"pnpm=0",
		]);
	});

	it("capdrop also works for a user that never had capabilities", async () => {
		const result = await bash(
			"capdrop /bin/bash -c 'echo ok; grep NoNewPrivs /proc/self/status'",
		);
		expect(result.exitCode, result.stderr).toBe(0);
		expect(result.stdout).toMatch(/ok\s+NoNewPrivs:\s+1/);
	});

	it("capdrop refuses to run the command when no-new-privs cannot be set", async () => {
		const result = await runDocker(
			image,
			["/bin/bash", "-c", "/usr/local/bin/capdrop /bin/echo ran; echo rc=$?"],
			{
				dockerArgs: [
					"--security-opt",
					`seccomp=${path.resolve(import.meta.dirname, "deny-no-new-privs.seccomp.json")}`,
				],
			},
		);
		expect(result.stdout).toContain("rc=70");
		expect(result.stdout).not.toMatch(/^ran$/m);
		expect(result.stderr).toMatch(/PR_SET_NO_NEW_PRIVS failed/);
	});

	it("capdrop exits 64 without a command, 127 for a missing one and 126 for one it cannot execute", async () => {
		const usage = await bash("capdrop; echo rc=$?");
		expect(usage.stdout).toContain("rc=64");
		const missing = await bash("capdrop /nonexistent; echo rc=$?");
		expect(missing.stdout).toContain("rc=127");
		const notExecutable = await bash("capdrop /etc; echo rc=$?");
		expect(notExecutable.stdout).toContain("rc=126");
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
});
