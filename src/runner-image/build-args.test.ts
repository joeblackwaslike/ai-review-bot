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
		const emittedValues = emitted.map((pair) =>
			pair.slice(pair.indexOf("=") + 1),
		);
		expect([...emittedValues].sort()).toEqual([...leaves].sort());
		expect(new Set(emitted.map((pair) => pair.split("=")[0])).size).toBe(
			emitted.length,
		);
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
