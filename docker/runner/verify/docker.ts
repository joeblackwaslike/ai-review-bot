import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { CONTAINER_TIMEOUT_MS } from "./timeouts.js";

export interface DockerResult {
	stdout: string;
	stderr: string;
	exitCode: number;
}

export interface RunDockerOptions {
	network?: "none" | "default";
	mounts?: string[];
	env?: Record<string, string> | undefined;
	user?: string | undefined;
	/** Extra `docker run` flags, such as `--cap-add ALL`, placed before the image name. */
	dockerArgs?: string[];
}

export interface ImageInspect {
	Architecture: string;
	Os: string;
	Size: number;
	Config: {
		Entrypoint: string[] | null;
		Cmd: string[] | null;
		User: string;
	};
}

const DOCKER_OWN_FAILURE = 125;

function docker(args: string[]): Promise<DockerResult> {
	return new Promise((resolve, reject) => {
		execFile(
			"docker",
			args,
			{
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
				timeout: CONTAINER_TIMEOUT_MS,
				killSignal: "SIGKILL",
			},
			(error, stdout, stderr) => {
				if (error && "code" in error && error.code === "ENOENT") {
					reject(
						new Error(
							"The docker command was not found. Install Docker to run the runner image tests.",
						),
					);
					return;
				}
				if (error?.killed || error?.signal) {
					const cause = error.killed
						? `timed out after ${CONTAINER_TIMEOUT_MS} ms`
						: `was killed by ${error.signal}`;
					reject(
						new Error(
							`docker ${args[0]} ${cause}. stderr: ${stderr.slice(-2000)}`,
						),
					);
					return;
				}
				if (typeof error?.code === "string") {
					reject(
						new Error(
							`docker ${args[0]} failed with ${error.code}: ${error.message}`,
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

async function removeContainer(name: string): Promise<string> {
	try {
		const removal = await docker(["rm", "-f", name]);
		if (removal.exitCode === 0 || /No such container/i.test(removal.stderr))
			return "";
		return ` Cleanup failed, remove it with: docker rm -f ${name} (${removal.stderr.trim()})`;
	} catch (cleanupError) {
		if (String(cleanupError).includes("ENOENT")) return "";
		return ` Cleanup failed, remove it with: docker rm -f ${name} (${String(cleanupError)})`;
	}
}

function dockerFailure(action: string, image: string, stderr: string): Error {
	return new Error(
		`docker could not ${action} ${image}: ${stderr.trim()}. Check that the Docker daemon is running and that the image is built (pnpm runner:build --tag ${image}).`,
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
	const [inspected] = JSON.parse(result.stdout) as Partial<ImageInspect>[];
	if (
		typeof inspected?.Os !== "string" ||
		typeof inspected.Architecture !== "string" ||
		typeof inspected.Config !== "object" ||
		inspected.Config === null
	) {
		throw new Error(
			`docker image inspect ${image} returned no usable image record: ${result.stdout.slice(0, 500)}`,
		);
	}
	return inspected as ImageInspect;
}

/** Runs a throwaway container from a local image as linux/amd64, offline unless asked otherwise, and returns its output. */
export async function runDocker(
	image: string,
	args: string[],
	options: RunDockerOptions = {},
): Promise<DockerResult> {
	const {
		network = "none",
		mounts = [],
		env = {},
		user,
		dockerArgs = [],
	} = options;
	const name = `verify-${randomBytes(6).toString("hex")}`;
	let result: DockerResult;
	try {
		result = await docker([
			"run",
			"--rm",
			"--name",
			name,
			"--platform",
			"linux/amd64",
			"--pull",
			"never",
			"--network",
			network,
			...(user ? ["--user", user] : []),
			...dockerArgs,
			...mounts.flatMap((mount) => ["-v", mount]),
			...Object.entries(env).flatMap(([name, value]) => [
				"-e",
				`${name}=${value}`,
			]),
			image,
			...args,
		]);
	} catch (error) {
		const cleanupNote = await removeContainer(name);
		if (cleanupNote && error instanceof Error) {
			error.message += cleanupNote;
		}
		throw error;
	}
	if (result.exitCode === DOCKER_OWN_FAILURE) {
		throw dockerFailure("run", image, result.stderr);
	}
	return result;
}
