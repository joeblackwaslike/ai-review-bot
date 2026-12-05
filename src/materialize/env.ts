import { join } from "node:path";

const DEFAULT_PATH = "/usr/local/bin:/usr/bin:/bin";

/**
 * Builds the explicit base environment for every child process (spec section 4).
 * Never reads `process.env`; `extra` overrides any key except HOME, the XDG dirs, the
 * git isolation keys (`GIT_CONFIG_*`, `GIT_TERMINAL_PROMPT`,
 * `GIT_LFS_SKIP_SMUDGE`), `LC_ALL`, `SERENA_USAGE_REPORTING` and, when `caBundle` is
 * given, `SSL_CERT_FILE` and `NODE_EXTRA_CA_CERTS`, which are re-applied after it.
 * Callers must pass the tool PATH via `extra`. In a sandbox whose firewall terminates
 * TLS, pass its CA bundle as `caBundle` so Python, uv and Node trust it.
 */
export function buildEnv(opts: {
	home: string;
	root: string;
	extra?: Record<string, string>;
	caBundle?: string;
}): Record<string, string> {
	const configHome = join(opts.home, ".config");
	if (opts.caBundle === "") throw new Error("caBundle must not be empty");
	const locked = {
		HOME: opts.home,
		XDG_CACHE_HOME: join(opts.home, ".cache"),
		XDG_CONFIG_HOME: configHome,
		GIT_TERMINAL_PROMPT: "0",
		GIT_LFS_SKIP_SMUDGE: "1",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: join(configHome, "ai-review-bot", "gitconfig"),
		LC_ALL: "C",
		SERENA_USAGE_REPORTING: "false",
		...(opts.caBundle !== undefined && {
			SSL_CERT_FILE: opts.caBundle,
			NODE_EXTRA_CA_CERTS: opts.caBundle,
		}),
	};
	return {
		PATH: DEFAULT_PATH,
		UV_CACHE_DIR: join(opts.root, "uv-cache"),
		UV_PYTHON_INSTALL_DIR: "/opt/ai-review-bot/python",
		UV_PYTHON_DOWNLOADS: "never",
		UV_NO_CONFIG: "1",
		UV_NO_PROGRESS: "1",
		...opts.extra,
		...locked,
	};
}
