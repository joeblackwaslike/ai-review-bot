import {
	TOOL_VERSIONS,
	type ToolVersions,
} from "../materialize/tool-versions.js";

/** Turns the pinned tool versions into flat `--build-arg NAME=value` pairs for `docker build`. */
export function runnerBuildArgs(
	versions: ToolVersions = TOOL_VERSIONS,
): string[] {
	const pins: Record<string, string> = {
		GIT_VERSION: versions.git.version,
		GIT_SHA256: versions.git.sha256,
		RIPGREP_VERSION: versions.ripgrep,
		COREUTILS_VERSION: versions.coreutils,
		PROCPS_VERSION: versions.procps,
		UTIL_LINUX_VERSION: versions.utilLinux,
		UV_VERSION: versions.uv,
		UV_SHA256: versions.uvSha256,
		NODE_VERSION: versions.node,
		NODE_SHA256: versions.nodeSha256,
		PNPM_VERSION: versions.pnpm,
		PYTHON_3_11: versions.python["3.11"],
		PYTHON_3_12: versions.python["3.12"],
		PYTHON_3_13: versions.python["3.13"],
		SERENA_VERSION: versions.serena,
		PYRIGHT_VERSION: versions.pyright,
		TYPESCRIPT_VERSION: versions.typescript,
		TYPESCRIPT_LANGUAGE_SERVER_VERSION: versions.typescriptLanguageServer,
		BASE_DIGEST: versions.baseDigest,
		DEBIAN_SNAPSHOT: versions.debianSnapshot,
	};
	return Object.entries(pins).flatMap(([name, value]) => {
		if (value === "") throw new Error(`Pin ${name} is empty`);
		return ["--build-arg", `${name}=${value}`];
	});
}
