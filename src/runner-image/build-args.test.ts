import { describe, expect, it } from "vitest";
import { TOOL_VERSIONS } from "../materialize/tool-versions.js";
import { runnerBuildArgs } from "./build-args.js";

function pairs(args: string[]): string[] {
	const values: string[] = [];
	for (let i = 0; i < args.length; i += 2) {
		expect(args[i]).toBe("--build-arg");
		values.push(args[i + 1] as string);
	}
	return values;
}

describe("runnerBuildArgs", () => {
	it("emits a build arg for every pin in TOOL_VERSIONS", () => {
		const values = pairs(runnerBuildArgs());
		const expected = [
			`GIT_VERSION=${TOOL_VERSIONS.git.version}`,
			`GIT_SHA256=${TOOL_VERSIONS.git.sha256}`,
			`RIPGREP_VERSION=${TOOL_VERSIONS.ripgrep}`,
			`COREUTILS_VERSION=${TOOL_VERSIONS.coreutils}`,
			`UV_VERSION=${TOOL_VERSIONS.uv}`,
			`NODE_VERSION=${TOOL_VERSIONS.node}`,
			`PNPM_VERSION=${TOOL_VERSIONS.pnpm}`,
			`PYTHON_3_11=${TOOL_VERSIONS.python["3.11"]}`,
			`PYTHON_3_12=${TOOL_VERSIONS.python["3.12"]}`,
			`PYTHON_3_13=${TOOL_VERSIONS.python["3.13"]}`,
			`SERENA_VERSION=${TOOL_VERSIONS.serena}`,
			`PYRIGHT_VERSION=${TOOL_VERSIONS.pyright}`,
			`TYPESCRIPT_VERSION=${TOOL_VERSIONS.typescript}`,
			`TYPESCRIPT_LANGUAGE_SERVER_VERSION=${TOOL_VERSIONS.typescriptLanguageServer}`,
			`BASE_DIGEST=${TOOL_VERSIONS.baseDigest}`,
			`DEBIAN_SNAPSHOT=${TOOL_VERSIONS.debianSnapshot}`,
		];
		expect([...values].sort()).toEqual([...expected].sort());
	});

	it("omits GIT_SHA256 when git comes from backports", () => {
		const values = pairs(
			runnerBuildArgs({
				...TOOL_VERSIONS,
				git: { version: "2.49.0-1~bpo13+1" },
			}),
		);
		expect(values.some((v) => v.startsWith("GIT_SHA256="))).toBe(false);
		expect(values).toContain("GIT_VERSION=2.49.0-1~bpo13+1");
	});

	it("throws naming the pin when a pin is an empty string", () => {
		expect(() => runnerBuildArgs({ ...TOOL_VERSIONS, uv: "" })).toThrow(
			/UV_VERSION/,
		);
	});
});
