import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { TOOL_VERSIONS } from "../src/materialize/tool-versions.js";

const version = TOOL_VERSIONS.pnpm;
const cacheDir =
	process.env.PNPM_CACHE_DIR ??
	join(homedir(), ".cache", "ai-review-bot", `pnpm-${version}`);
const bin = join(cacheDir, "node_modules", ".bin", "pnpm");

function installedVersion(): string | null {
	if (!existsSync(bin)) return null;
	try {
		return execFileSync(bin, ["--version"], {
			cwd: cacheDir,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "inherit"],
		}).trim();
	} catch {
		return null;
	}
}

if (installedVersion() !== version) {
	mkdirSync(cacheDir, { recursive: true });
	writeFileSync(join(cacheDir, "package.json"), "{}");
	execFileSync(
		"npm",
		[
			"install",
			"--prefix",
			cacheDir,
			"--no-audit",
			"--no-fund",
			`pnpm@${version}`,
		],
		{ cwd: cacheDir, stdio: ["ignore", "ignore", "inherit"] },
	);
	const found = installedVersion();
	if (found !== version) {
		throw new Error(
			`pnpm at ${bin} reports ${found ?? "no version"}, expected ${version}`,
		);
	}
}
console.log(bin);
