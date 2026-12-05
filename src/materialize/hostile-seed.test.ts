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

	it("every Node release the Dockerfile mirrors or downloads for the hostile fixture is the fixture's version", () => {
		const dockerfile = readRepoFile("docker/runner/Dockerfile");
		const versions = [
			...dockerfile.matchAll(
				/(?:node-mirror|download\/release)\/(v\d+\.\d+\.\d+)/g,
			),
		].map((match) => match[1]);
		expect(versions.length).toBeGreaterThanOrEqual(4);
		expect(new Set(versions)).toEqual(new Set([`v${HOSTILE_NODE_VERSION}`]));
	});
});
