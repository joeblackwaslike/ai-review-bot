import { execFile } from "node:child_process";
import {
	copyFile,
	mkdtemp,
	readdir,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { filesUnder } from "../../scripts/files-under.js";
import { forbiddenImports } from "../../scripts/forbidden-imports.js";

const run = promisify(execFile);
const SCRIPT = fileURLToPath(
	new URL("../../scripts/bundle-job.ts", import.meta.url),
);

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
		expect(forbiddenImports(source)).toEqual([]);
	});

	it("is a single self-contained module that starts under node", async () => {
		const result = await run("node", [bundlePath]).catch(
			(error: { code?: number; stderr?: string }) => error,
		);

		expect(result).toMatchObject({
			code: 2,
			stderr: expect.stringContaining("usage: job.mjs <jobDir> <root>"),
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

describe("a bundle uploaded alone", () => {
	it("loads config and skill prompts from inside the bundle", async () => {
		const built = await mkdtemp(join(tmpdir(), "bundle-probe-"));
		const alone = await mkdtemp(join(tmpdir(), "bundle-alone-"));
		try {
			const probe = fileURLToPath(
				new URL("./embedded.probe.ts", import.meta.url),
			);
			const { stdout } = await run(
				"bun",
				[SCRIPT, "--entry", probe, "--outdir", built],
				{ timeout: 60_000 },
			);
			const lone = join(alone, "job.mjs");
			await copyFile(stdout.trim(), lone);

			const ran = await run("node", [lone], { cwd: alone });

			expect(JSON.parse(ran.stdout)).toEqual({
				minSeverity: expect.stringMatching(/^P[0-3]$/),
				promptChars: expect.any(Number),
			});
			expect(JSON.parse(ran.stdout).promptChars).toBeGreaterThan(500);
		} finally {
			await rm(built, { recursive: true, force: true });
			await rm(alone, { recursive: true, force: true });
		}
	}, 120_000);
});

describe("the rejection path", () => {
	it.each([
		[
			"a bare package",
			'import { Octokit } from "octokit";\nconsole.log(Octokit);',
		],
		[
			"a scoped Octokit package",
			'import { Octokit } from "@octokit/rest";\nconsole.log(Octokit);',
		],
		[
			"an Octokit subpath",
			'import { x } from "octokit/webhooks";\nconsole.log(x);',
		],
		[
			"a sandbox subpath",
			'import { x } from "@vercel/sandbox/dist/index.js";\nconsole.log(x);',
		],
		[
			"a dynamic import",
			'const m = await import("@vercel/sandbox");\nconsole.log(m);',
		],
	])(
		"fails the build and publishes nothing for %s",
		async (_name, code) => {
			const work = await mkdtemp(join(tmpdir(), "bundle-reject-"));
			try {
				const entry = join(work, "entry.mjs");
				const out = join(work, "out");
				await writeFile(entry, code);

				const failure = await run(
					"bun",
					[SCRIPT, "--entry", entry, "--outdir", out],
					{
						timeout: 60_000,
					},
				).then(
					() => null,
					(error: { code?: number; stderr?: string }) => error,
				);

				expect(failure?.code).toBeGreaterThan(0);
				expect(failure?.stderr).toContain("must not hold");
				const published = await readdir(out).catch(() => []);
				expect(published.filter((n) => n.endsWith(".mjs"))).toEqual([]);
			} finally {
				await rm(work, { recursive: true, force: true });
			}
		},
		90_000,
	);
});

describe("filesUnder", () => {
	it("lists in one order whatever order the filesystem enumerates", async () => {
		const names = ["b.md", "a.md", "z/", "m.md"];
		const reversed = [...names].reverse();
		const tree = (order: string[]) => ({
			root: order,
			"root/z": ["y.md", "x.md"],
		});
		const read = (order: string[]) => async (dir: string) =>
			(tree(order)[dir as "root"] ?? []).map((name) => ({
				name: name.replace("/", ""),
				isDirectory: () => name.endsWith("/"),
			}));

		const first = await filesUnder("root", read(names));
		const second = await filesUnder("root", read(reversed));

		expect(first).toEqual(second);
		expect(first).toEqual([
			"root/a.md",
			"root/b.md",
			"root/m.md",
			"root/z/x.md",
			"root/z/y.md",
		]);
	});
});

describe("forbiddenImports", () => {
	it.each([
		'import { Octokit } from "octokit";',
		"import { Octokit } from 'octokit';",
		'import "octokit";',
		'import"octokit";',
		'const m = await import("octokit");',
		'const m = import(\n  "@vercel/sandbox"\n);',
		'const m = require("@octokit/rest");',
		'export * from "@octokit/core";',
		'import { Sandbox } from "@vercel/sandbox";',
		'import x from "@vercel/sandbox/dist/index.js";',
		'import x from "octokit/webhooks";',
		'import*as o from"octokit";',
		"const m = await import(`octokit`);",
		"const m = require(`@octokit/rest`);",
		'const m = __require("octokit");',
		'var x = __toESM(__require("@vercel/sandbox/dist/x.js"));',
	])("finds %j", (code) => {
		expect(forbiddenImports(code)).toHaveLength(1);
	});

	it.each([
		'import { x } from "node:fs";',
		'import { x } from "./octokit.js";',
		'import { x } from "octokit-like";',
		'const a = "octokit";',
		'log("octokit docs");',
		'const imported = "octokit";',
		'import x from "@vercel/functions";',
	])("ignores %j", (code) => {
		expect(forbiddenImports(code)).toEqual([]);
	});
});
