import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(
	new URL("../../scripts/bundle-job.ts", import.meta.url),
);
const FORBIDDEN = /["'](?:@vercel\/sandbox|octokit|@octokit\/[^"']+)["']/;

let outdir: string;
let bundlePath: string;
let source: string;

beforeAll(async () => {
	outdir = await mkdtemp(join(tmpdir(), "bundle-job-"));
	const { stdout } = await run("bun", [SCRIPT, "--outdir", outdir], {
		timeout: 60_000,
	});
	bundlePath = stdout.trim();
	source = await readFile(bundlePath, "utf8");
}, 90_000);

afterAll(async () => {
	await rm(outdir, { recursive: true, force: true });
});

describe("bundle-job", () => {
	it("writes a content-hashed job-<hash>.mjs", () => {
		expect(basename(bundlePath)).toMatch(/^job-[0-9a-f]{12}\.mjs$/);
	});

	it("imports nothing from @vercel/sandbox or Octokit", () => {
		expect(source).not.toMatch(FORBIDDEN);
	});

	it("is a single self-contained module that starts under node", async () => {
		const result = await run("node", [bundlePath]).catch(
			(error: { code?: number; stderr?: string }) => error,
		);

		expect(result).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("usage: job.mjs <jobDir>"),
		});
	});

	it("derives the same name from the same source", async () => {
		const second = await mkdtemp(join(tmpdir(), "bundle-job-"));
		try {
			const { stdout } = await run("bun", [SCRIPT, "--outdir", second], {
				timeout: 60_000,
			});

			expect(basename(stdout.trim())).toBe(basename(bundlePath));
		} finally {
			await rm(second, { recursive: true, force: true });
		}
	}, 90_000);
});
