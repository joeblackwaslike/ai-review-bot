import { readFileSync } from "node:fs";
import path from "node:path";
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

function splitPair(pair: string): [string, string] {
	const split = pair.indexOf("=");
	return [pair.slice(0, split), pair.slice(split + 1)];
}

function leafValues(node: unknown): string[] {
	if (typeof node === "string") return [node];
	if (node === undefined || node === null) return [];
	return Object.values(node).flatMap(leafValues);
}

describe("runnerBuildArgs", () => {
	it("emits a build arg for every pin in TOOL_VERSIONS", () => {
		const emitted = pairs(runnerBuildArgs());
		const leaves = leafValues(TOOL_VERSIONS);
		expect(emitted).toHaveLength(leaves.length);
		const emittedValues = emitted.map((pair) => splitPair(pair)[1]);
		expect([...emittedValues].sort()).toEqual([...leaves].sort());
		expect(new Set(emitted.map((pair) => splitPair(pair)[0])).size).toBe(
			emitted.length,
		);
	});

	it("wires every build arg name to its own TOOL_VERSIONS leaf", () => {
		const emitted = Object.fromEntries(pairs(runnerBuildArgs()).map(splitPair));
		expect(emitted).toEqual({
			GIT_VERSION: TOOL_VERSIONS.git.version,
			GIT_SHA256: TOOL_VERSIONS.git.sha256,
			RIPGREP_VERSION: TOOL_VERSIONS.ripgrep,
			COREUTILS_VERSION: TOOL_VERSIONS.coreutils,
			PROCPS_VERSION: TOOL_VERSIONS.procps,
			UTIL_LINUX_VERSION: TOOL_VERSIONS.utilLinux,
			UV_VERSION: TOOL_VERSIONS.uv,
			UV_SHA256: TOOL_VERSIONS.uvSha256,
			NODE_VERSION: TOOL_VERSIONS.node,
			NODE_SHA256: TOOL_VERSIONS.nodeSha256,
			PNPM_VERSION: TOOL_VERSIONS.pnpm,
			PYTHON_3_11: TOOL_VERSIONS.python["3.11"],
			PYTHON_3_12: TOOL_VERSIONS.python["3.12"],
			PYTHON_3_13: TOOL_VERSIONS.python["3.13"],
			SERENA_VERSION: TOOL_VERSIONS.serena,
			PYRIGHT_VERSION: TOOL_VERSIONS.pyright,
			TYPESCRIPT_VERSION: TOOL_VERSIONS.typescript,
			TYPESCRIPT_LANGUAGE_SERVER_VERSION:
				TOOL_VERSIONS.typescriptLanguageServer,
			BASE_DIGEST: TOOL_VERSIONS.baseDigest,
			DEBIAN_SNAPSHOT: TOOL_VERSIONS.debianSnapshot,
		});
	});

	it("declares every emitted build arg in the Dockerfile", () => {
		const dockerfile = readFileSync(
			path.resolve(import.meta.dirname, "../../docker/runner/Dockerfile"),
			"utf8",
		);
		const declared = new Set(
			[...dockerfile.matchAll(/^ARG (\w+)$/gm)].map((match) => match[1]),
		);
		for (const pair of pairs(runnerBuildArgs())) {
			const [name] = splitPair(pair);
			expect(declared, `ARG ${name}`).toContain(name);
		}
	});

	it("emits a build arg for every ARG the Dockerfile declares", () => {
		const dockerfile = readFileSync(
			path.resolve(import.meta.dirname, "../../docker/runner/Dockerfile"),
			"utf8",
		);
		const declared = [...dockerfile.matchAll(/^ARG (\w+)$/gm)].map(
			(match) => match[1],
		);
		const emitted = new Set(
			pairs(runnerBuildArgs()).map((pair) => splitPair(pair)[0]),
		);
		for (const name of declared) {
			expect(emitted, `--build-arg ${name}`).toContain(name);
		}
	});

	it("throws naming the pin when a pin is an empty string", () => {
		expect(() => runnerBuildArgs({ ...TOOL_VERSIONS, uv: "" })).toThrow(
			/UV_VERSION/,
		);
	});
});
