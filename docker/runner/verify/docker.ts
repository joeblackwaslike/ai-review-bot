import { execFile } from "node:child_process";

export interface DockerResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface RunDockerOptions {
	network?: "none" | "default";
	mounts?: string[];
	env?: Record<string, string>;
}

export interface ImageInspect {
	Architecture: string;
	Os: string;
	Size: number;
	Config: { Entrypoint: string[] | null; Cmd: string[] | null };
}

const DOCKER_OWN_FAILURE = 125;

function docker(args: string[]): Promise<DockerResult> {
	return new Promise((resolve, reject) => {
		execFile(
			"docker",
			args,
			{ encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
			(error, stdout, stderr) => {
				if (error && "code" in error && error.code === "ENOENT") {
					reject(
						new Error(
							"The docker command was not found. Install Docker to run the runner image tests.",
						),
					);
					return;
				}
				const exitCode =
					error && typeof error.code === "number" ? error.code : error ? 1 : 0;
				resolve({ stdout, stderr, exitCode });
			},
		);
	});
}

function dockerFailure(action: string, image: string, stderr: string): Error {
	return new Error(
		`docker could not ${action} ${image}: ${stderr.trim()}. Check that the Docker daemon is running and that the image is built (pnpm runner:build -- --tag ${image}).`,
	);
}

/** Names the image under test from the RUNNER_IMAGE environment variable, failing when it is unset. */
export function runnerImage(): string {
	const image = process.env.RUNNER_IMAGE?.trim();
	if (!image) {
		throw new Error(
			"RUNNER_IMAGE is not set. Run the tests as: RUNNER_IMAGE=runner:dev pnpm test:runner",
		);
	}
	return image;
}

/** Returns `docker image inspect` data for a local image, failing with an explanatory error when docker or the image is unavailable. */
export async function inspectImage(image: string): Promise<ImageInspect> {
	const result = await docker(["image", "inspect", image]);
	if (result.exitCode !== 0) {
		throw dockerFailure("inspect", image, result.stderr);
	}
	return (JSON.parse(result.stdout) as ImageInspect[])[0] as ImageInspect;
}

/** Runs a throwaway container from a local image as linux/amd64, offline unless asked otherwise, and returns its output. */
export async function runDocker(
	image: string,
	args: string[],
	options: RunDockerOptions = {},
): Promise<DockerResult> {
	const { network = "none", mounts = [], env = {} } = options;
	const result = await docker([
		"run",
		"--rm",
		"--platform",
		"linux/amd64",
		"--pull",
		"never",
		"--network",
		network,
		...mounts.flatMap((mount) => ["-v", mount]),
		...Object.entries(env).flatMap(([name, value]) => [
			"-e",
			`${name}=${value}`,
		]),
		image,
		...args,
	]);
	if (result.exitCode === DOCKER_OWN_FAILURE) {
		throw dockerFailure("run", image, result.stderr);
	}
	return result;
}
