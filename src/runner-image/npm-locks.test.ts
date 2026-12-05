import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_VERSIONS } from "../materialize/tool-versions.js";

interface Lockfile {
	lockfileVersion: number;
	packages: Record<
		string,
		{
			version?: string;
			integrity?: string;
			optionalDependencies?: Record<string, string>;
			libc?: string[];
			os?: string[];
			cpu?: string[];
		}
	>;
}

const root = path.resolve(import.meta.dirname, "../../docker/runner");

function readJson<T>(relative: string): T {
	return JSON.parse(readFileSync(path.join(root, relative), "utf8")) as T;
}

const dockerfile = readFileSync(path.join(root, "Dockerfile"), "utf8")
	.split("\n")
	.filter((line) => !line.trimStart().startsWith("#"))
	.join("\n");

it("locks the linux x64 glibc pnpm binary the shim needs", () => {
	const lock = readJson<Lockfile>("npm/pnpm/package-lock.json");
	expect(
		lock.packages["node_modules/pnpm"]?.optionalDependencies,
	).toMatchObject({ "@pnpm/exe.linux-x64": TOOL_VERSIONS.pnpm });
	expect(lock.packages["node_modules/@pnpm/exe.linux-x64"]).toMatchObject({
		libc: ["glibc"],
		os: ["linux"],
		cpu: ["x64"],
	});
});

describe.each([
	["pnpm", TOOL_VERSIONS.pnpm],
	["pyright", TOOL_VERSIONS.pyright],
])("runner image npm lock for %s", (name, version) => {
	const manifest = readJson<{ dependencies: Record<string, string> }>(
		`npm/${name}/package.json`,
	);
	const lock = readJson<Lockfile>(`npm/${name}/package-lock.json`);

	it("pins the TOOL_VERSIONS version exactly", () => {
		expect(manifest.dependencies).toEqual({ [name]: version });
		expect(lock.packages[`node_modules/${name}`]?.version).toBe(version);
	});

	it("carries an integrity hash for every installed package", () => {
		const installed = Object.entries(lock.packages).filter(
			([key]) => key !== "",
		);
		expect(installed.length).toBeGreaterThan(0);
		for (const [key, entry] of installed) {
			expect(entry.integrity, key).toMatch(/^sha512-/);
		}
	});

	it("pins the registry for the install", () => {
		expect(dockerfile).toMatch(
			new RegExp(
				`npm ci --prefix /opt/ai-review-bot/${name} [^\\n]*--registry=https://registry.npmjs.org/ `,
			),
		);
	});

	it("is installed by npm ci from the copied lock", () => {
		expect(dockerfile).toContain(
			`COPY --chown=root:root docker/runner/npm/${name}/ /opt/ai-review-bot/${name}/`,
		);
		expect(dockerfile).toContain(`npm ci --prefix /opt/ai-review-bot/${name} `);
	});
});
