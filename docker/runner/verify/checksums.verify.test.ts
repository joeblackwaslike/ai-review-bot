import { execFile } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";
import {
	TOOL_VERSIONS,
	type ToolVersions,
} from "../../../src/materialize/tool-versions.js";
import { runnerBuildArgs } from "../../../src/runner-image/build-args.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "../../..");
const WRONG_SHA256 = "0".repeat(64);
const BUILD_TIMEOUT_MS = 15 * 60 * 1000;

function buildTarget(
	target: string,
	versions: ToolVersions,
): Promise<{ status: number; output: string }> {
	return new Promise((resolve) => {
		execFile(
			"docker",
			[
				"buildx",
				"build",
				"--platform",
				"linux/amd64",
				"--target",
				target,
				"--progress",
				"plain",
				...runnerBuildArgs(versions),
				"-f",
				path.join(REPO_ROOT, "docker/runner/Dockerfile"),
				REPO_ROOT,
			],
			{
				encoding: "utf8",
				cwd: REPO_ROOT,
				timeout: BUILD_TIMEOUT_MS,
				maxBuffer: 64 * 1024 * 1024,
			},
			(error, stdout, stderr) =>
				resolve({
					status:
						error && typeof error.code === "number"
							? error.code
							: error
								? 1
								: 0,
					output: `${stdout}${stderr}`,
				}),
		);
	});
}

describe("runner image download checksums", () => {
	it.each([
		["node", "fetch", { ...TOOL_VERSIONS, nodeSha256: WRONG_SHA256 }],
		["uv", "fetch", { ...TOOL_VERSIONS, uvSha256: WRONG_SHA256 }],
		[
			"git",
			"git-build",
			{ ...TOOL_VERSIONS, git: { ...TOOL_VERSIONS.git, sha256: WRONG_SHA256 } },
		],
	])(
		"fails the build when the %s checksum is wrong",
		async (_name, target, versions) => {
			const result = await buildTarget(target, versions);
			expect(result.status).not.toBe(0);
			expect(result.output).toMatch(/computed checksum did NOT match|FAILED/);
		},
		BUILD_TIMEOUT_MS,
	);
});
