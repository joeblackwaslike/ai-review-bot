import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { TOOL_VERSIONS } from "../materialize/tool-versions.js";

const requirements = readFileSync(
	path.resolve(
		import.meta.dirname,
		"../../docker/runner/serena-requirements.txt",
	),
	"utf8",
);

const buildRequirements = readFileSync(
	path.resolve(
		import.meta.dirname,
		"../../docker/runner/serena-build-requirements.txt",
	),
	"utf8",
);

const dockerfile = readFileSync(
	path.resolve(import.meta.dirname, "../../docker/runner/Dockerfile"),
	"utf8",
);

const regenerate = `env -u UV_INDEX -u UV_INDEX_URL -u UV_EXTRA_INDEX_URL -u UV_DEFAULT_INDEX sh -c 'echo "serena-agent==${TOOL_VERSIONS.serena}" | uv pip compile - --generate-hashes --no-config --default-index https://pypi.org/simple --exclude-newer $(date +%F) --python-platform x86_64-unknown-linux-gnu --python-version ${TOOL_VERSIONS.python["3.12"]} --only-binary :all: --no-binary proxy-tools --output-file docker/runner/serena-requirements.txt'`;

describe("serena-requirements.txt", () => {
	it("pins serena-agent to the TOOL_VERSIONS version with a hash", () => {
		const entry = new RegExp(
			`^serena-agent==${TOOL_VERSIONS.serena.replaceAll(".", "\\.")} \\\\\\n\\s+--hash=sha256:[0-9a-f]{64}`,
			"m",
		);
		expect(
			requirements,
			`serena-requirements.txt is stale. Regenerate it with: ${regenerate}`,
		).toMatch(entry);
	});

	it("was compiled for the TOOL_VERSIONS CPython 3.12 patch release", () => {
		expect(
			requirements,
			`serena-requirements.txt was compiled for a different Python. Regenerate it with: ${regenerate}`,
		).toContain(`--python-version ${TOOL_VERSIONS.python["3.12"]} `);
	});

	it("is installed by one uv command with hashes required and no source builds beyond proxy-tools", () => {
		const install = dockerfile
			.split("\n")
			.find(
				(line) =>
					line.includes("uv pip install") &&
					line.includes("-r /tmp/serena-requirements.txt"),
			);
		expect(install, "no uv pip install line reads the lock").toBeDefined();
		for (const flag of [
			/ --require-hashes /,
			/ --no-deps /,
			/ --only-binary :all: /,
			/ --no-binary proxy-tools /,
			/ --no-build-isolation-package proxy-tools /,
		]) {
			expect(install, String(flag)).toMatch(flag);
		}
		expect(dockerfile).toMatch(/&& uv pip check /);
	});

	it("installs the proxy-tools build backend from a hashed pin and removes it afterwards", () => {
		expect(buildRequirements).toMatch(
			/^setuptools==\S+ \\\n\s+--hash=sha256:[0-9a-f]{64}/m,
		);
		const buildInstall = dockerfile.search(
			/--require-hashes [^\n]*-r \/tmp\/serena-build-requirements\.txt/,
		);
		const lockInstall = dockerfile.search(
			/--require-hashes [^\n]*-r \/tmp\/serena-requirements\.txt/,
		);
		const uninstall = dockerfile.search(
			/&& uv pip uninstall [^\n]* setuptools /,
		);
		expect(buildInstall).toBeGreaterThan(-1);
		expect(lockInstall).toBeGreaterThan(buildInstall);
		expect(uninstall).toBeGreaterThan(lockInstall);
	});

	it("hashes every pinned distribution", () => {
		const blocks = requirements
			.split(/\n(?=[A-Za-z0-9_.-]+==)/)
			.filter((block) => /^[A-Za-z0-9_.-]+==/.test(block));
		expect(blocks.length).toBeGreaterThan(1);
		for (const block of blocks) {
			expect(block, block.split("\n")[0]).toMatch(/--hash=sha256:[0-9a-f]{64}/);
		}
	});
});
