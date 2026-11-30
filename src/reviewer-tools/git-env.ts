const INHERITED = ["PATH", "TMPDIR", "SYSTEMROOT", "LANG"];

/** Minimal env for a git child: an allowlist from process.env plus isolation settings, so no parent secret or repo-redirecting GIT_* variable reaches git. */
export function isolatedEnv(): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const name of INHERITED) {
		const value = process.env[name];
		if (value !== undefined) env[name] = value;
	}
	return {
		...env,
		GIT_CONFIG_GLOBAL: "/dev/null",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_NO_REPLACE_OBJECTS: "1",
		GIT_TERMINAL_PROMPT: "0",
		GIT_LFS_SKIP_SMUDGE: "1",
		LC_ALL: "C",
	};
}
