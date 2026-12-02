import path from "node:path";
import { buildEnv } from "../../../src/materialize/env.js";
import { runDocker } from "./docker.js";

export const ORIGINAL_HOME = "/opt/ai-review-bot/serena-home";
export const TRUST_ALL = `sed -i 's/^trusted_project_path_patterns: \\[\\]$/trusted_project_path_patterns: ["**"]/' "$SERENA_HOME/serena_config.yml"`;

const SERENA = "/opt/ai-review-bot/serena/bin";
const verifyDir = import.meta.dirname;
const FIXTURE_MOUNTS = {
	sample: path.resolve(verifyDir, "../sample"),
	hostile: path.resolve(verifyDir, "../fixtures/hostile"),
};
const MARKERS_SEPARATOR = "---markers---";

export interface SerenaProcess {
	exe: string;
	argv: string[];
	resolved: string[];
}

export interface SerenaRun {
	exitCode: number;
	stderr: string;
	result: string;
	processes: SerenaProcess[];
	markers: string[];
}

export interface SerenaRunOptions {
	fixture: keyof typeof FIXTURE_MOUNTS;
	tool: string;
	args: Record<string, unknown>;
	setup?: string;
	env?: Record<string, string>;
}

/**
 * Starts the pinned Serena in a throwaway container with the job layer's base
 * environment, no network and an empty uv cache, calls one tool against a copy of
 * the fixture, and returns its result, stderr log, the container's processes
 * while Serena was up, and the files the fixtures wrote under /tmp/markers.
 * `setup` is bash that runs after the fixture and a copy of the Serena home are in
 * place and before Serena starts.
 */
export async function runSerena(
	image: string,
	options: SerenaRunOptions,
): Promise<SerenaRun> {
	const script = `
		set -e
		mkdir -p "$HOME" "$UV_CACHE_DIR" /tmp/markers
		cp -r /fixture /tmp/project
		mkdir -p /tmp/project/.serena
		cp /tmp/project/serena-project.yml /tmp/project/.serena/project.yml
		cp -r ${ORIGINAL_HOME} "$SERENA_HOME"
		${options.setup ?? ""}
		set +e
		${SERENA}/python /verify/serena_call.py ${SERENA}/serena /tmp/project "$SERENA_TOOL" "$SERENA_ARGS"
		status=$?
		echo ${MARKERS_SEPARATOR}
		ls /tmp/markers
		exit $status
	`;
	const result = await runDocker(image, ["/bin/bash", "-c", script], {
		mounts: [
			`${verifyDir}:/verify:ro`,
			`${FIXTURE_MOUNTS[options.fixture]}:/fixture:ro`,
		],
		env: {
			...buildEnv({
				home: "/tmp/job-home",
				root: "/tmp/job-root",
				extra: {
					SERENA_HOME: "/tmp/serena-home",
					...options.env,
				},
			}),
			SERENA_TOOL: options.tool,
			SERENA_ARGS: JSON.stringify(options.args),
		},
	});
	const separator = result.stdout.lastIndexOf(`\n${MARKERS_SEPARATOR}\n`);
	if (separator === -1) {
		throw new Error(
			`Serena run printed no ${MARKERS_SEPARATOR} separator (exit ${result.exitCode}). stderr: ${result.stderr.slice(-2000)}`,
		);
	}
	const output = result.stdout.slice(0, separator);
	const markerList = result.stdout.slice(separator);
	const lastLine = output.trim().split("\n").at(-1) ?? "";
	const parsed = lastLine.startsWith("{")
		? (JSON.parse(lastLine) as { result: string; processes: SerenaProcess[] })
		: { result: "", processes: [] };
	return {
		exitCode: result.exitCode,
		stderr: result.stderr,
		result: parsed.result,
		processes: parsed.processes,
		markers: markerList.split("\n").filter((m) => m && m !== MARKERS_SEPARATOR),
	};
}

/** Returns the tsserver scripts the run's processes were started with, one entry per tsserver process. */
export function tsserverScripts(run: SerenaRun): string[] {
	return run.processes.flatMap((p) =>
		p.argv.filter((arg) => arg.endsWith("/typescript/lib/tsserver.js")),
	);
}
