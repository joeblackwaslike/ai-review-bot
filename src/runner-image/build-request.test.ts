import { describe, expect, it } from "vitest";
import { BUILD_USAGE, parseBuildRequest } from "./build-request.js";

describe("parseBuildRequest", () => {
	it("defaults the tag from the target", () => {
		expect(parseBuildRequest(["runner"])).toEqual({
			target: "runner",
			tag: "runner:dev",
		});
		expect(parseBuildRequest(["test"])).toEqual({
			target: "test",
			tag: "runner:test",
		});
	});

	it("takes the tag from --tag", () => {
		expect(parseBuildRequest(["runner", "--tag", "runner:x"]).tag).toBe(
			"runner:x",
		);
	});

	it("rejects the literal -- that pnpm forwards instead of silently ignoring the tag", () => {
		expect(() => parseBuildRequest(["runner", "--", "--tag", "x"])).toThrow(
			BUILD_USAGE,
		);
	});

	it.each([
		[[]],
		[["other"]],
		[["runner", "test"]],
	])("rejects the arguments %j", (argv) => {
		expect(() => parseBuildRequest(argv)).toThrow(BUILD_USAGE);
	});

	it("names the usage for an unknown option", () => {
		expect(() => parseBuildRequest(["runner", "--bogus"])).toThrow(BUILD_USAGE);
	});
});
