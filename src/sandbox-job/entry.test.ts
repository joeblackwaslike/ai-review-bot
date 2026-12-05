import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const run = promisify(execFile);
const ENTRY = fileURLToPath(new URL("./entry.ts", import.meta.url));

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "job-entry-"));
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

const exitCode = async (args: string[]): Promise<number> =>
	run("bun", [ENTRY, ...args], { timeout: 60_000 }).then(
		() => 0,
		(error: { code?: number }) => error.code ?? -1,
	);

describe("entry", () => {
	it("exits 1 and writes nothing when the job dir is inside the checkout area", async () => {
		const inside = join(root, "wt", "1", "wt-1");
		await mkdir(inside, { recursive: true });
		await writeFile(
			join(inside, "input.json"),
			JSON.stringify({ version: 1, toolEnv: { root } }),
		);

		expect(await exitCode([inside, root])).toBe(1);

		expect(await readdir(inside)).toEqual(["input.json"]);
	}, 90_000);

	it("exits 2 with usage when the trusted root is missing", async () => {
		expect(await exitCode([root])).toBe(2);
	}, 90_000);
});
