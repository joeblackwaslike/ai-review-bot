import { parseArgs } from "node:util";

export const BUILD_USAGE =
	"usage: bun docker/runner/build.ts <runner|test> [--tag <name>]";

export interface BuildRequest {
	target: "runner" | "test";
	tag: string;
}

function parse(argv: string[]) {
	try {
		return parseArgs({
			args: argv,
			allowPositionals: true,
			options: { tag: { type: "string", short: "t" } },
		});
	} catch (error) {
		throw new Error(`${(error as Error).message}\n${BUILD_USAGE}`);
	}
}

/** Parses the build script's command line into a target and image tag, throwing the usage text for anything else. */
export function parseBuildRequest(argv: string[]): BuildRequest {
	const { positionals, values } = parse(argv);
	const target = positionals[0];
	if (positionals.length !== 1 || (target !== "runner" && target !== "test")) {
		throw new Error(BUILD_USAGE);
	}
	return {
		target,
		tag: values.tag ?? `runner:${target === "test" ? "test" : "dev"}`,
	};
}
