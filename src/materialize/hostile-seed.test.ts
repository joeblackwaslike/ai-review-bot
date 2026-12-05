import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { HOSTILE_NODE_VERSION } from "./hostile-node-repo.js";

const readRepoFile = (path: string) =>
	readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");

describe("hostile node fixture pins", () => {
	it("the image seed manifest asks for the same Node runtime as the fixture builder", () => {
		const seed = JSON.parse(
			readRepoFile("docker/runner/hostile-seed/package.json"),
		);
		expect(seed.devEngines.runtime.version).toBe(HOSTILE_NODE_VERSION);
		expect(seed.engines.runtime.version).toBe(HOSTILE_NODE_VERSION);
	});

	it("the Dockerfile mirrors the SHASUMS files for the same Node runtime", () => {
		const dockerfile = readRepoFile("docker/runner/Dockerfile");
		expect(dockerfile).toContain(`/node-mirror/v${HOSTILE_NODE_VERSION}`);
		expect(dockerfile).toContain(
			`/download/release/v${HOSTILE_NODE_VERSION}/SHASUMS256.txt`,
		);
	});
});
