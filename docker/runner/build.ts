import { spawnSync } from "node:child_process";
import path from "node:path";
import { runnerBuildArgs } from "../../src/runner-image/build-args.js";
import { parseBuildRequest } from "../../src/runner-image/build-request.js";

const repoRoot = path.resolve(import.meta.dirname, "../..");

let request: ReturnType<typeof parseBuildRequest>;
try {
	request = parseBuildRequest(process.argv.slice(2));
} catch (error) {
	console.error((error as Error).message);
	process.exit(2);
}

const result = spawnSync(
	"docker",
	[
		"buildx",
		"build",
		"--platform",
		"linux/amd64",
		"--load",
		"--target",
		request.target,
		"--tag",
		request.tag,
		...runnerBuildArgs(),
		"-f",
		path.join(repoRoot, "docker/runner/Dockerfile"),
		repoRoot,
	],
	{ stdio: "inherit", cwd: repoRoot },
);
if (result.error) console.error(result.error.message);
if (result.signal) console.error(`docker build was killed by ${result.signal}`);
process.exit(result.status ?? 1);
