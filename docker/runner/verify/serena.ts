import path from "node:path";
import { buildEnv } from "../../../src/materialize/env.js";
import { runDocker } from "./docker.js";
import { CONTAINER_TIMEOUT_MS } from "./timeouts.js";

export const ORIGINAL_HOME = "/opt/ai-review-bot/serena-home";
export const TRUST_ALL = `sed -i 's/^trusted_project_path_patterns: \\[\\]$/trusted_project_path_patterns: ["**"]/' "$SERENA_HOME/serena_config.yml"`;

const SERENA = "/opt/ai-review-bot/serena/bin";
const verifyDir = import.meta.dirname;
const FIXTURE_MOUNTS = {
	sample: path.resolve(verifyDir, "../sample"),
	hostile: path.resolve(verifyDir, "../fixtures/hostile"),
};
const MARKERS_SEPARATOR = "---markers---";
const CALL_TIMEOUT_SECONDS = Math.floor(CONTAINER_TIMEOUT_MS / 1000) - 10;

export interface SerenaProcess {
	exe: string;
	argv: string[];
	resolved: string[];
}

export interface SerenaRun {
	exitCode: number;
	stderr: string;
	result: string;
	isError: boolean;
	processes: SerenaProcess[];
	tools: string[];
	markers: string[];
}

export interface SerenaRunOptions {
	fixture: keyof typeof FIXTURE_MOUNTS;
	tool: string;
	args: Record<string, unknown>;
	setup?: string;
	env?: Record<string, string>;
	expectToolError?: boolean;
	/** Serena's `--context`; the default context is Serena's own default, `desktop-app`. */
	context?: string;
	/** Runs as root, for setup that edits or moves the read-only /opt tree. */
	asRoot?: boolean;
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
		${SERENA}/python /verify/serena_call.py ${SERENA}/serena /tmp/project "$SERENA_TOOL" "$SERENA_ARGS" ${CALL_TIMEOUT_SECONDS}
		status=$?
		echo ${MARKERS_SEPARATOR}
		ls /tmp/markers
		exit $status
	`;
	const result = await runDocker(image, ["/bin/bash", "-c", script], {
		user: options.asRoot ? "root" : undefined,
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
			...(options.context ? { SERENA_CONTEXT: options.context } : {}),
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
	const parsed = parseDriverOutput(lastLine, result.exitCode, result.stderr);
	if (parsed.isError && !options.expectToolError) {
		throw new Error(
			`Serena tool ${options.tool} returned an error: ${parsed.result.slice(0, 2000)}`,
		);
	}
	return {
		exitCode: result.exitCode,
		stderr: result.stderr,
		result: parsed.result,
		isError: parsed.isError,
		processes: parsed.processes,
		tools: parsed.tools,
		markers: markerList.split("\n").filter((m) => m && m !== MARKERS_SEPARATOR),
	};
}

interface DriverOutput {
	result: string;
	isError: boolean;
	processes: SerenaProcess[];
	tools: string[];
}

function parseDriverOutput(
	line: string,
	exitCode: number,
	stderr: string,
): DriverOutput {
	const failure = (reason: string) =>
		new Error(
			`Serena driver ${reason} (exit ${exitCode}). stderr: ${stderr.slice(-2000)}`,
		);
	if (!line.startsWith("{")) throw failure("printed no JSON result");
	try {
		return JSON.parse(line) as DriverOutput;
	} catch {
		throw failure("printed malformed JSON");
	}
}

/** Returns the tsserver scripts the run's processes were started with, one entry per tsserver process. */
export function tsserverScripts(run: SerenaRun): string[] {
	return run.processes.flatMap((p) =>
		p.argv.filter((arg) => arg.endsWith("/typescript/lib/tsserver.js")),
	);
}
