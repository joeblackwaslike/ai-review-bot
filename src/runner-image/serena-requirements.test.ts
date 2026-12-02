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

describe("serena-requirements.txt", () => {
	it("pins serena-agent to the TOOL_VERSIONS version with a hash", () => {
		const entry = new RegExp(
			`^serena-agent==${TOOL_VERSIONS.serena.replaceAll(".", "\\.")} \\\\\\n\\s+--hash=sha256:[0-9a-f]{64}`,
			"m",
		);
		expect(requirements).toMatch(entry);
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
