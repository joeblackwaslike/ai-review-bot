import { join } from "node:path";

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

/**
 * Builds the explicit base environment for every child process (spec section 4).
 * Never reads `process.env`; `extra` overrides any key, including PATH.
 */
export function buildEnv(opts: {
	home: string;
	root: string;
	extra?: Record<string, string>;
}): Record<string, string> {
	const configHome = join(opts.home, ".config");
	return {
		HOME: opts.home,
		XDG_CACHE_HOME: join(opts.home, ".cache"),
		XDG_CONFIG_HOME: configHome,
		PATH: DEFAULT_PATH,
		LC_ALL: "C",
		GIT_TERMINAL_PROMPT: "0",
		GIT_LFS_SKIP_SMUDGE: "1",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: join(configHome, "ai-review-bot", "gitconfig"),
		UV_CACHE_DIR: join(opts.root, "uv-cache"),
		UV_PYTHON_INSTALL_DIR: "/opt/ai-review-bot/python",
		UV_PYTHON_DOWNLOADS: "never",
		UV_NO_CONFIG: "1",
		UV_NO_PROGRESS: "1",
		...opts.extra,
	};
}
