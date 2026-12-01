import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { TOOL_VERSIONS } from "../src/materialize/tool-versions.js";

const version = TOOL_VERSIONS.pnpm;
const override = process.env.PNPM_CACHE_DIR?.trim();
const cacheDir = resolve(
	override || join(homedir(), ".cache", "ai-review-bot", `pnpm-${version}`),
);
const bin = join(cacheDir, "node_modules", ".bin", "pnpm");

function installedVersion(): string | null {
	if (!existsSync(bin)) return null;
	try {
		const manifest = JSON.parse(
			readFileSync(
				join(cacheDir, "node_modules", "pnpm", "package.json"),
				"utf8",
			),
		) as { version?: string };
		return manifest.version ?? null;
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
