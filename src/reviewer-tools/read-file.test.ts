import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";
import { readFile } from "./read-file.js";
import type { BlobReader, Workspace } from "./types.js";

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

function workspace(over: Partial<Workspace> = {}): Workspace {
	return {
		headRoot: "/unused",
		baseRoot: async () => "/unused",
		renamedFrom: () => undefined,
		excluded: () => false,
		skippedPaths: [],
		trusted: true,
		...over,
	};
}

const numbered = (count: number): string =>
	`${Array.from({ length: count }, (_, i) => `line ${i + 1}`).join("\n")}\n`;

async function setup(
	files: Record<string, string | Buffer>,
	opts: Parameters<typeof makeFixtureRepo>[1] = {},
	ws: Partial<Workspace> = {},
) {
	const repo = await makeFixtureRepo(files, opts);
	dirs.push(repo.dir);
	return {
		repo,
		env: { blobs: gitShowReader(repo.dir, repo), ws: workspace(ws) },
	};
}

describe("readFile paging", () => {
	it("returns the first 120 lines numbered from 1", async () => {
		const { env } = await setup({ "a.txt": numbered(300) });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.returned).toBe(120);
		expect(page.total).toBe(300);
		expect(page.items[0]).toEqual({ n: 1, text: "line 1" });
		expect(page.next_offset).toBe(120);
		expect(page.bytes).toBeGreaterThan(0);
	});

	it("pages with a 0-based offset and a limit", async () => {
		const { env } = await setup({ "a.txt": numbered(50) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			offset: 10,
			limit: 5,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.n)).toEqual([11, 12, 13, 14, 15]);
		expect(page.next_offset).toBe(15);
	});

	it("clamps a limit above the cap and reports the applied limit", async () => {
		const { env } = await setup({ "a.txt": numbered(900) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			limit: 100000,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.limit).toBe(500);
		expect(page.notes).toEqual(["limit clamped to 500"]);
		expect(page.returned).toBe(page.limit);
	});

	it("centers around_line with window lines on each side", async () => {
		const { env } = await setup({ "a.txt": numbered(100) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			around_line: 50,
			window: 3,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.n)).toEqual([47, 48, 49, 50, 51, 52, 53]);
	});

	it("starts at line 1 when around_line is near the top", async () => {
		const { env } = await setup({ "a.txt": numbered(100) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			around_line: 2,
			window: 5,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.n).toBe(1);
	});

	it("stops at the last line when around_line is near the end", async () => {
		const { env } = await setup({ "a.txt": numbered(10) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			around_line: 9,
			window: 5,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.n)).toEqual([4, 5, 6, 7, 8, 9, 10]);
	});

	it("returns an empty page when around_line is beyond the end", async () => {
		const { env } = await setup({ "a.txt": numbered(10) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			around_line: 500,
			window: 3,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items).toEqual([]);
		expect(page.total).toBe(10);
	});

	it("clamps a window above the cap and says so", async () => {
		const { env } = await setup({ "a.txt": numbered(1000) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			around_line: 500,
			window: 100000,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.returned).toBe(499);
		expect(page.items[0]?.n).toBe(251);
		expect(page.notes).toEqual(["window clamped to 249"]);
	});

	it("returns an empty page when the offset is past the end", async () => {
		const { env } = await setup({ "a.txt": numbered(5) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			offset: 99,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items).toEqual([]);
		expect(page.total).toBe(5);
		expect(page.next_offset).toBeNull();
	});

	it("returns bad_args when both range modes are sent", async () => {
		const { env } = await setup({ "a.txt": numbered(5) });
		const result = await readFile(env, {
			path: "a.txt",
			ref: "head",
			offset: 1,
			around_line: 2,
		});
		expect(result).toMatchObject({ error: "bad_args" });
	});

	it("returns bad_args for a limit under 1 and a negative offset", async () => {
		const { env } = await setup({ "a.txt": numbered(5) });
		expect(
			await readFile(env, { path: "a.txt", ref: "head", limit: 0 }),
		).toMatchObject({ error: "bad_args" });
		expect(
			await readFile(env, { path: "a.txt", ref: "head", offset: -1 }),
		).toMatchObject({ error: "bad_args" });
	});
});

describe("readFile content", () => {
	it("drops the trailing carriage return from CRLF lines", async () => {
		const { env } = await setup({ "a.txt": "one\r\ntwo\r\n" });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.text)).toEqual(["one", "two"]);
	});

	it("replaces invalid UTF-8 with the replacement character", async () => {
		const { env } = await setup({
			"bad.txt": Buffer.from([0x61, 0xff, 0x62, 0x0a]),
		});
		const page = await readFile(env, { path: "bad.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("a\uFFFDb");
	});

	it("reads a file with no trailing newline", async () => {
		const { env } = await setup({ "a.txt": "one\ntwo" });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.text)).toEqual(["one", "two"]);
	});

	it("reads an empty file as zero lines", async () => {
		const { env } = await setup({ "a.txt": "" });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.total).toBe(0);
		expect(page.items).toEqual([]);
	});

	it("counts one line for a single newline-terminated line", async () => {
		const { env } = await setup({ "a.txt": "a\n" });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.total).toBe(1);
	});

	it("cuts a line at 500 characters", async () => {
		const { env } = await setup({ "a.txt": `${"x".repeat(900)}\n` });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toHaveLength(500);
	});

	it("reads each side from its own commit", async () => {
		const { env } = await setup(
			{ "a.txt": "old\n" },
			{ second: { "a.txt": "new\n" } },
		);
		const base = await readFile(env, { path: "a.txt", ref: "base" });
		const head = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in base || "error" in head) throw new Error("read failed");
		expect(base.items[0]?.text).toBe("old");
		expect(head.items[0]?.text).toBe("new");
	});
});

describe("readFile renames", () => {
	it("reads the old path on base when the new path is absent there", async () => {
		const { env } = await setup(
			{ "old.ts": "content\n" },
			{ second: { "old.ts": null, "new.ts": "content\n" } },
			{ renamedFrom: (p) => (p === "new.ts" ? "old.ts" : undefined) },
		);
		const page = await readFile(env, { path: "new.ts", ref: "base" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("content");
	});

	it("reads base's own file when the path exists there even if it was also a rename target", async () => {
		const { env } = await setup(
			{ "A.ts": "base A\n", "other.ts": "other\n" },
			{ second: { "A.ts": "new A\n" } },
			{ renamedFrom: (p) => (p === "A.ts" ? "other.ts" : undefined) },
		);
		const page = await readFile(env, { path: "A.ts", ref: "base" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("base A");
	});

	it("returns excluded when the renamed-from path is excluded, without reading it", async () => {
		const read = vi.fn().mockResolvedValue({ kind: "missing" });
		const { env } = await setup(
			{ "a.txt": "x\n" },
			{},
			{
				renamedFrom: (p) => (p === "new.ts" ? "secret.ts" : undefined),
				excluded: (p) => p === "secret.ts",
			},
		);
		const result = await readFile(
			{ ...env, blobs: { read } },
			{ path: "new.ts", ref: "base" },
		);
		expect(result).toMatchObject({ error: "excluded" });
		expect(read).toHaveBeenCalledTimes(1);
		expect(read).not.toHaveBeenCalledWith("base", "secret.ts");
	});

	it("does not apply the rename rule on head", async () => {
		const { env } = await setup(
			{ "old.ts": "content\n" },
			{},
			{ renamedFrom: () => "old.ts" },
		);
		const result = await readFile(env, { path: "ghost.ts", ref: "head" });
		expect(result).toMatchObject({ error: "not_found" });
	});
});

describe("readFile errors", () => {
	it("returns not_found for a missing file", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		expect(
			await readFile(env, { path: "nope.txt", ref: "head" }),
		).toMatchObject({ error: "not_found" });
	});

	it("returns directory for a tree", async () => {
		const { env } = await setup({ "d/a.txt": "x\n" });
		expect(await readFile(env, { path: "d", ref: "head" })).toMatchObject({
			error: "directory",
		});
	});

	it("returns submodule for a gitlink", async () => {
		const repo = await makeFixtureRepo({ "a.txt": "x\n" });
		dirs.push(repo.dir);
		const { execFileSync } = await import("node:child_process");
		const opts = { cwd: repo.dir };
		execFileSync(
			"git",
			["update-index", "--add", "--cacheinfo", `160000,${repo.baseSha},sub`],
			opts,
		);
		execFileSync(
			"git",
			["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "sub"],
			opts,
		);
		const headSha = execFileSync("git", ["rev-parse", "HEAD"], opts)
			.toString()
			.trim();
		const env = {
			blobs: gitShowReader(repo.dir, { ...repo, headSha }),
			ws: workspace(),
		};
		expect(await readFile(env, { path: "sub", ref: "head" })).toMatchObject({
			error: "submodule",
		});
	});

	it("returns binary for a file with NUL bytes", async () => {
		const { env } = await setup({ "b.bin": "ab\0cd" });
		expect(await readFile(env, { path: "b.bin", ref: "head" })).toMatchObject({
			error: "binary",
		});
	});

	it("returns lfs_pointer for a Git LFS pointer file", async () => {
		const { env } = await setup({
			"big.dat":
				"version https://git-lfs.github.com/spec/v1\noid sha256:abc\nsize 10\n",
		});
		expect(await readFile(env, { path: "big.dat", ref: "head" })).toMatchObject(
			{ error: "lfs_pointer" },
		);
	});

	it("returns too_large for an oversize blob and the next read still works", async () => {
		const { env } = await setup({
			"huge.txt": `${"x".repeat(2 * 1024 * 1024 + 10)}\n`,
			"small.txt": "ok\n",
		});
		expect(
			await readFile(env, { path: "huge.txt", ref: "head" }),
		).toMatchObject({ error: "too_large" });
		const next = await readFile(env, { path: "small.txt", ref: "head" });
		expect(next).toMatchObject({ total: 1 });
	});

	it("returns tool_failed when the blob reader throws", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const blobs: BlobReader = {
			read: async () => {
				throw new Error("git exploded");
			},
		};
		const result = await readFile(
			{ ...env, blobs },
			{ path: "a.txt", ref: "head" },
		);
		expect(result).toMatchObject({ error: "tool_failed" });
	});

	it("returns excluded without calling the blob reader", async () => {
		const read = vi.fn();
		const { env } = await setup(
			{ "a.txt": "x\n" },
			{},
			{
				excluded: (p) => p === "a.txt",
			},
		);
		const result = await readFile(
			{ ...env, blobs: { read } },
			{ path: "a.txt", ref: "head" },
		);
		expect(result).toMatchObject({ error: "excluded" });
		expect(read).not.toHaveBeenCalled();
	});

	it.each([
		["./ prefix is normalized, not rejected", "./a.txt", undefined],
		[".GIT/config", ".GIT/config", "bad_path"],
		["backslash", "a\\b", "bad_path"],
		["NUL", "a\0b", "bad_path"],
		["dotdot", "../a.txt", "bad_path"],
		["absolute", "/etc/passwd", "bad_path"],
	])("handles path %s", async (_name, path, code) => {
		const read = vi.fn().mockResolvedValue({ kind: "missing" });
		const { env } = await setup({ "a.txt": "x\n" });
		const result = await readFile(
			{ ...env, blobs: { read } },
			{ path, ref: "head" },
		);
		if (code) {
			expect(result).toMatchObject({ error: code });
			expect(read).not.toHaveBeenCalled();
		} else {
			expect(read).toHaveBeenCalledWith("head", "a.txt");
		}
	});
});

describe("readFile byte cap", () => {
	it("stops a page at 64 KiB of text and points next_offset at the first unreturned line", async () => {
		const wide = `${Array.from({ length: 500 }, () => "x".repeat(400)).join("\n")}\n`;
		const { env } = await setup({ "wide.txt": wide });
		const page = await readFile(env, {
			path: "wide.txt",
			ref: "head",
			limit: 500,
		});
		if ("error" in page) throw new Error(page.message);
		const bytes = page.items.reduce((n, i) => n + Buffer.byteLength(i.text), 0);
		expect(bytes).toBeLessThanOrEqual(64 * 1024);
		expect(page.returned).toBe(page.items.length);
		expect(page.returned).toBeLessThan(500);
		expect(page.next_offset).toBe(page.returned);
		expect(page.notes.join(" ")).toMatch(/64 KiB/);
	});
});
