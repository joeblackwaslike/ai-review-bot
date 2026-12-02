import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { runnerBuildArgs } from "../../src/runner-image/build-args.js";

const { positionals, values } = parseArgs({
	allowPositionals: true,
	options: { tag: { type: "string", short: "t" } },
});
const target = positionals[0];
if (target !== "runner" && target !== "test") {
	console.error(
		"usage: bun docker/runner/build.ts <runner|test> [--tag <name>]",
	);
	process.exit(2);
}
const tag = values.tag ?? `runner:${target === "test" ? "test" : "dev"}`;

const result = spawnSync(
	"docker",
	[
		"buildx",
		"build",
		"--platform",
		"linux/amd64",
		"--load",
		"--target",
		target,
		"--tag",
		tag,
		...runnerBuildArgs(),
		"-f",
		"docker/runner/Dockerfile",
		".",
	],
	{ stdio: "inherit" },
);
if (result.error) console.error(result.error.message);
process.exit(result.status ?? 1);
