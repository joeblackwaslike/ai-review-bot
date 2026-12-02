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
