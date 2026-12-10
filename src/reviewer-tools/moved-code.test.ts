import { execFile } from "node:child_process";
import { access, chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";
import { createGitRunner, TRUNCATED_MARK } from "./git-runner.js";
import { type MovedCodeResult, runMovedCode } from "./moved-code.js";
import type { ToolError } from "./types.js";

const exec = promisify(execFile);
const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

const block = (tag: string, n: number): string[] =>
	Array.from(
		{ length: n },
		(_, i) => `export const ${tag}Value${i} = compute${tag}Result(${i});`,
	);

const text = (lines: string[]): string => `${lines.join("\n")}\n`;

async function setup(
	files: Record<string, string>,
	second: Record<string, string | null>,
	maxBytes?: number,
) {
	const repo = await makeFixtureRepo(files, { second });
	dirs.push(repo.dir);
	const git = createGitRunner({
		cwd: repo.dir,
		baseSha: repo.baseSha,
		headSha: repo.headSha,
		env: isolatedEnv(),
		...(maxBytes === undefined ? {} : { maxBytes }),
	});
	const changed = new Set(Object.keys(second));
	return { repo, git, changed };
}

function ok(result: MovedCodeResult | ToolError): MovedCodeResult {
	if ("error" in result) throw new Error(`${result.error}: ${result.message}`);
	return result;
}

describe("runMovedCode file operations", () => {
	it("reports a renamed file with edits as R with its similarity", async () => {
		const body = block("rename", 20);
		const edited = [...body];
		edited[3] = "export const changedLine = somethingElseEntirely();";
		const { git, changed } = await setup(
			{ "old.ts": text(body) },
			{ "old.ts": null, "new.ts": text(edited) },
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.files).toHaveLength(1);
		expect(result.files[0]).toMatchObject({
			status: "R",
			old: "old.ts",
			new: "new.ts",
		});
		expect(result.files[0]?.similarity).toBeGreaterThanOrEqual(50);
		expect(result.files[0]?.similarity).toBeLessThan(100);
	});

	it("reports a copied file as C", async () => {
		const body = block("copy", 20);
		const { git, changed } = await setup(
			{ "src.ts": text(body) },
			{ "copy.ts": text(body) },
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.files).toEqual([
			{ status: "C", old: "src.ts", new: "copy.ts", similarity: 100 },
		]);
	});

	it("keeps spaces and non-ASCII characters in renamed paths", async () => {
		const body = block("names", 20);
		const { git, changed } = await setup(
			{ "dir one/my file.ts": text(body) },
			{ "dir one/my file.ts": null, "dír/ñew fíle é.ts": text(body) },
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.files).toEqual([
			{
				status: "R",
				old: "dir one/my file.ts",
				new: "dír/ñew fíle é.ts",
				similarity: 100,
			},
		]);
	});
});

describe("runMovedCode blocks", () => {
	const moved = block("moved", 6);

	it("pairs a block moved between files", async () => {
		const { git, changed } = await setup(
			{
				"a.ts": text([
					"header line stays in the first file",
					...moved,
					"footer line stays in the first file",
				]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text([
					"header line stays in the first file",
					"footer line stays in the first file",
				]),
				"b.ts": text(["other file start line stays put", ...moved]),
			},
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.blocks).toEqual([
			{
				from: { path: "a.ts", start: 2, end: 7 },
				to: { path: "b.ts", start: 2, end: 7 },
				lines: 6,
			},
		]);
		expect(result.items).toEqual(
			expect.arrayContaining([
				{ path: "a.ts", line: 2, end: 7 },
				{ path: "b.ts", line: 2, end: 7 },
			]),
		);
	});

	it("pairs a block whose only change is indentation", async () => {
		const { git, changed } = await setup(
			{
				"a.ts": text(["header line stays in the first file", ...moved]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text(["header line stays in the first file"]),
				"b.ts": text([
					"other file start line stays put",
					...moved.map((l) => `        ${l}`),
				]),
			},
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.blocks).toHaveLength(1);
		expect(result.blocks[0]).toMatchObject({
			from: { path: "a.ts", start: 2, end: 7 },
			to: { path: "b.ts", start: 2, end: 7 },
			lines: 6,
		});
	});

	it("reports only the unchanged lines when the body changed in transit", async () => {
		const edited = [...moved];
		edited[2] = "export const rewrittenInTransit = somethingCompletelyNew();";
		const { git, changed } = await setup(
			{
				"a.ts": text(["header line stays in the first file", ...moved]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text(["header line stays in the first file"]),
				"b.ts": text(["other file start line stays put", ...edited]),
			},
		);
		const result = ok(await runMovedCode(git, {}, changed));
		const paired = result.blocks.filter((b) => b.from && b.to);
		expect(paired.length).toBeGreaterThan(0);
		expect(paired.reduce((sum, b) => sum + b.lines, 0)).toBe(5);
		expect(result.notes.join(" ")).toMatch(/changed in transit/);
		expect(result.notes.join(" ")).toMatch(/renamed symbol/);
	});

	it("keeps spaces and non-ASCII characters in block paths", async () => {
		const { git, changed } = await setup(
			{
				"my dir/a file.ts": text([
					"header line stays in the first file",
					...moved,
				]),
				"dír/é.ts": text(["other file start line stays put"]),
			},
			{
				"my dir/a file.ts": text(["header line stays in the first file"]),
				"dír/é.ts": text(["other file start line stays put", ...moved]),
			},
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.blocks).toEqual([
			{
				from: { path: "my dir/a file.ts", start: 2, end: 7 },
				to: { path: "dír/é.ts", start: 2, end: 7 },
				lines: 6,
			},
		]);
	});

	it("returns empty lists when the PR moves nothing", async () => {
		const { git, changed } = await setup(
			{ "a.ts": text(block("plain", 10)) },
			{
				"a.ts": text([
					...block("plain", 9),
					"export const lastLineChanged = true;",
				]),
			},
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result).toMatchObject({
			files: [],
			blocks: [],
			truncated: false,
			omitted: 0,
		});
	});

	it("keeps the largest 20 blocks and counts the rest as omitted", async () => {
		const seps = Array.from({ length: 25 }, (_, i) => `separator marker ${i}`);
		const withBlocks = seps.flatMap((sep, i) => [
			sep,
			`export function movedFn${i}Alpha(argumentOne) {`,
			`return transformValue${i}Beta(argumentOne);`,
		]);
		const { git, changed } = await setup(
			{ "a.ts": text(withBlocks), "b.ts": text(seps) },
			{ "a.ts": text(seps), "b.ts": text(withBlocks) },
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.blocks).toHaveLength(20);
		expect(result.omitted).toBe(5);
		expect(result.truncated).toBe(true);
	});

	it("filters to one path when given", async () => {
		const { git, changed } = await setup(
			{
				"a.ts": text(["header line stays in the first file", ...moved]),
				"b.ts": text(["other file start line stays put"]),
				"c.ts": text(["third file line that is never touched"]),
			},
			{
				"a.ts": text(["header line stays in the first file"]),
				"b.ts": text(["other file start line stays put", ...moved]),
				"c.ts": text([
					"third file line that is never touched",
					"an added line in the third file",
				]),
			},
		);
		const hit = ok(await runMovedCode(git, { path: "b.ts" }, changed));
		expect(hit.blocks).toHaveLength(1);
		const miss = ok(await runMovedCode(git, { path: "c.ts" }, changed));
		expect(miss.blocks).toEqual([]);
	});

	it("reports truncated, not an error, when git output passes the byte cap", async () => {
		const { git, changed } = await setup(
			{
				"a.ts": text(["header line stays in the first file", ...moved]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text(["header line stays in the first file"]),
				"b.ts": text(["other file start line stays put", ...moved]),
			},
			120,
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.truncated).toBe(true);
	});
});

describe("runMovedCode origins", () => {
	const moved = block("origin", 6);

	async function originRepo() {
		return setup(
			{
				"a.ts": text(["header line stays in the first file", ...moved]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text(["header line stays in the first file"]),
				"b.ts": text([
					"other file start line stays put",
					...moved,
					"a brand new line added by this pull request",
				]),
			},
		);
	}

	it("names the older path and commit for a moved range", async () => {
		const { repo, git, changed } = await originRepo();
		const result = ok(
			await runMovedCode(
				git,
				{ origin: { path: "b.ts", start: 2, end: 7 } },
				changed,
			),
		);
		expect(result.origins).toEqual([
			{ path: "a.ts", sha: repo.baseSha, lines: 6 },
		]);
	});

	it("reports a blame failure through the callback and keeps the rename and move data", async () => {
		const { git, changed } = await originRepo();
		const reports: string[] = [];
		const result = ok(
			await runMovedCode(
				git,
				{ origin: { path: "b.ts", start: 50, end: 60 } },
				changed,
				undefined,
				undefined,
				(d) => reports.push(d),
			),
		);
		expect(result.origins_unavailable).toBe(true);
		expect(reports).toHaveLength(1);
		expect(reports[0]?.length).toBeLessThanOrEqual(200);
		const note = result.notes.at(-1) ?? "";
		expect(note).toContain("git blame failed");
		expect(note).toMatch(/has only \d+ lines/);
		expect(note).not.toContain(git.headSha);
		expect(note).not.toContain("Command failed");
		expect(note).not.toContain("--line-porcelain");
		expect(note.length).toBeLessThanOrEqual(400);
	});

	it("reports the PR commit for a newly added range", async () => {
		const { repo, git, changed } = await originRepo();
		const result = ok(
			await runMovedCode(
				git,
				{ origin: { path: "b.ts", start: 8, end: 8 } },
				changed,
			),
		);
		expect(result.origins).toEqual([
			{ path: "b.ts", sha: repo.headSha, lines: 1 },
		]);
	});

	it("rejects an origin path that the PR did not change", async () => {
		const { git, changed } = await originRepo();
		const result = await runMovedCode(
			git,
			{ origin: { path: "untouched.ts", start: 1, end: 2 } },
			changed,
		);
		expect(result).toMatchObject({ error: "bad_args" });
	});

	it("rejects an origin range longer than 200 lines", async () => {
		const { git, changed } = await originRepo();
		const result = await runMovedCode(
			git,
			{ origin: { path: "b.ts", start: 1, end: 201 } },
			changed,
		);
		expect(result).toMatchObject({ error: "bad_args" });
	});
});

describe("runMovedCode repository-supplied programs", () => {
	async function trap(name: string) {
		const scratch = await mkdtemp(join(tmpdir(), "moved-code-trap-"));
		dirs.push(scratch);
		const marker = join(scratch, `${name}-ran`);
		const script = join(scratch, `${name}.sh`);
		await writeFile(
			script,
			`#!/bin/sh\ntouch '${marker}'\n[ -n "$1" ] && cat "$1" 2>/dev/null\nexit 0\n`,
		);
		await chmod(script, 0o755);
		return { marker, script };
	}

	const exists = (path: string) =>
		access(path).then(
			() => true,
			() => false,
		);

	const body = block("trap", 20);
	const edited = [...body];
	edited[4] = "export const editedForTheTrap = true;";

	it("does not run a diff.external program from repository config", async () => {
		const { repo, git, changed } = await setup(
			{ "a.ts": text(body) },
			{ "a.ts": text(edited) },
		);
		const { marker, script } = await trap("external");
		await exec("git", ["config", "diff.external", script], { cwd: repo.dir });
		await exec("git", ["diff", repo.baseSha, repo.headSha], {
			cwd: repo.dir,
			env: isolatedEnv(),
		}).catch(() => undefined);
		expect(await exists(marker)).toBe(true);
		await rm(marker);
		ok(await runMovedCode(git, {}, changed));
		expect(await exists(marker)).toBe(false);
	});

	it("does not run a textconv driver named by .gitattributes", async () => {
		const { repo, git, changed } = await setup(
			{ "a.ts": text(body), ".gitattributes": "*.ts diff=evil\n" },
			{ "a.ts": text(edited) },
		);
		const { marker, script } = await trap("textconv");
		await exec("git", ["config", "diff.evil.textconv", script], {
			cwd: repo.dir,
		});
		await exec("git", ["diff", repo.baseSha, repo.headSha], {
			cwd: repo.dir,
			env: isolatedEnv(),
		}).catch(() => undefined);
		expect(await exists(marker)).toBe(true);
		await rm(marker);
		ok(
			await runMovedCode(
				git,
				{ origin: { path: "a.ts", start: 1, end: 10 } },
				changed,
			),
		);
		expect(await exists(marker)).toBe(false);
	});
});

describe("runMovedCode name-status truncation", () => {
	it("drops the final entry when the name-status output was cut off", async () => {
		const git = {
			baseSha: "b",
			headSha: "h",
			run: async (args: string[]) =>
				args.includes("--name-status")
					? `R100\0a.ts\0b.ts\0R100\0c.ts\0d${TRUNCATED_MARK}`
					: "",
		};
		const result = ok(await runMovedCode(git, {}, new Set()));
		expect(result.files).toEqual([
			{ status: "R", old: "a.ts", new: "b.ts", similarity: 100 },
		]);
		expect(result.truncated).toBe(true);
	});
});

describe("runMovedCode awkward inputs", () => {
	const moved = block("awkward", 6);

	it("handles a filename starting with a dash, including blame", async () => {
		const { git, changed } = await setup(
			{
				"-a.ts": text(["header line stays in the first file", ...moved]),
				"-b.ts": text(["other file start line stays put"]),
			},
			{
				"-a.ts": text(["header line stays in the first file"]),
				"-b.ts": text(["other file start line stays put", ...moved]),
			},
		);
		const result = ok(
			await runMovedCode(
				git,
				{ origin: { path: "-b.ts", start: 2, end: 7 } },
				changed,
			),
		);
		expect(result.blocks).toHaveLength(1);
		expect(result.blocks[0]?.to?.path).toBe("-b.ts");
		expect(result.origins?.[0]).toMatchObject({ path: "-a.ts", lines: 6 });
	});

	it("reports a renamed file whose name contains a newline", async () => {
		const body = block("newline", 20);
		const { git, changed } = await setup(
			{ "we\nird.ts": text(body) },
			{ "we\nird.ts": null, "normal.ts": text(body) },
		);
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.files).toEqual([
			{ status: "R", old: "we\nird.ts", new: "normal.ts", similarity: 100 },
		]);
	});

	it("normalizes the origin path before blaming", async () => {
		const { git, changed } = await setup(
			{
				"a.ts": text(["header line stays in the first file", ...moved]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text(["header line stays in the first file"]),
				"b.ts": text(["other file start line stays put", ...moved]),
			},
		);
		const result = ok(
			await runMovedCode(
				git,
				{ origin: { path: "./b.ts", start: 2, end: 7 } },
				changed,
			),
		);
		expect(result.origins?.[0]?.path).toBe("a.ts");
	});

	it("reports only the real move when repository config recolors ordinary lines", async () => {
		const header = "header line stays in the first file";
		const { repo, git, changed } = await setup(
			{
				"a.ts": text([header, ...moved, ...block("removedPlain", 5)]),
				"b.ts": text(["other file start line stays put"]),
			},
			{
				"a.ts": text([header, ...block("addedPlain", 5)]),
				"b.ts": text(["other file start line stays put", ...moved]),
			},
		);
		for (const [key, value] of [
			["color.diff.old", "blue"],
			["color.diff.new", "magenta"],
			["color.diff.oldMoved", "red"],
			["color.diff.newMoved", "green"],
			["color.diff.frag", "yellow"],
		] as const) {
			await exec("git", ["config", key, value], { cwd: repo.dir });
		}
		const result = ok(await runMovedCode(git, {}, changed));
		expect(result.blocks).toEqual([
			{
				from: { path: "a.ts", start: 2, end: 7 },
				to: { path: "b.ts", start: 2, end: 7 },
				lines: 6,
			},
		]);
	});
});

describe("createGitRunner limits", () => {
	const slow = ["-c", "alias.slow=!sleep 5", "slow"];

	async function runner() {
		const { git } = await setup({ "a.ts": "x\n" }, { "a.ts": "y\n" });
		return git.run.bind(git);
	}

	it("returns the truncation mark when a call passes its timeout", async () => {
		const run = await runner();
		const out = await run(slow, { timeoutMs: 200 });
		expect(out.endsWith(TRUNCATED_MARK)).toBe(true);
	});

	it("rejects and stops the child when the caller aborts", async () => {
		const run = await runner();
		const controller = new AbortController();
		const started = Date.now();
		const pending = run(slow, { signal: controller.signal });
		setTimeout(() => controller.abort(), 100);
		await expect(pending).rejects.toMatchObject({ name: "AbortError" });
		expect(Date.now() - started).toBeLessThan(3000);
	});
});
