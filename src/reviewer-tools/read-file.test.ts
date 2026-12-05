import { rm } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";
import { type ReadFileInput, readFile } from "./read-file.js";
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

	const ignoredNote = (names: string) =>
		`${names} ignored because around_line was given; to page, drop around_line and window and send offset and limit`;

	it.each([
		[{ offset: 0, limit: 65 }, "offset and limit"],
		[{ offset: 1 }, "offset"],
		[{ limit: 65 }, "limit"],
		[{ offset: 10, limit: 5 }, "offset and limit"],
		[{ offset: -1, limit: 0 }, "offset and limit"],
	])("reads the around_line window and notes ignored paging for %j", async (paging, names) => {
		const { env } = await setup({ "a.txt": numbered(100) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			...paging,
			around_line: 50,
			window: 3,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.items.map((i) => i.n)).toEqual([47, 48, 49, 50, 51, 52, 53]);
		expect(page.notes).toEqual([ignoredNote(names)]);
	});

	it("lists the ignored-paging note before the window clamp note", async () => {
		const { env } = await setup({ "a.txt": numbered(600) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			offset: 5,
			limit: 10,
			around_line: 300,
			window: 100000,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.notes).toEqual([
			ignoredNote("offset and limit"),
			"window clamped to 249",
		]);
	});

	it("adds no note when only offset and limit are sent", async () => {
		const { env } = await setup({ "a.txt": numbered(100) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			offset: 10,
			limit: 5,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.notes).toEqual([]);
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
		expect(page.notes).toEqual(["1 line cut at 500 characters"]);
	});

	it("counts every cut line on the page in the note", async () => {
		const long = "y".repeat(501);
		const { env } = await setup({ "a.txt": `${long}\nshort\n${long}\n` });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.notes).toEqual(["2 lines cut at 500 characters"]);
	});

	it("adds no cut note when no line is cut", async () => {
		const { env } = await setup({ "a.txt": `${"z".repeat(500)}\n` });
		const page = await readFile(env, { path: "a.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.notes).toEqual([]);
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
	it("reports the real reason when the renamed-from path is too large", async () => {
		const blobs: BlobReader = {
			read: async (_ref, path) =>
				path === "old.ts"
					? { kind: "too_large", bytes: 3_000_000 }
					: { kind: "missing" },
		};
		const result = await readFile(
			{
				blobs,
				ws: workspace({
					renamedFrom: (p) => (p === "new.ts" ? "old.ts" : undefined),
				}),
			},
			{ path: "new.ts", ref: "base" },
		);
		expect(result).toMatchObject({ error: "too_large" });
	});

	it("reads the old path on base when the new path is absent there", async () => {
		const { env } = await setup(
			{ "old.ts": "content\n" },
			{ second: { "old.ts": null, "new.ts": "content\n" } },
			{ renamedFrom: (p) => (p === "new.ts" ? "old.ts" : undefined) },
		);
		const page = await readFile(env, { path: "new.ts", ref: "base" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("content");
		expect(page.notes).toEqual(["read base path old.ts (renamed from)"]);
	});

	it("returns not_found when the renamed-from path is missing on base too", async () => {
		const { env } = await setup(
			{ "a.txt": "x\n" },
			{ second: { "new.ts": "content\n" } },
			{ renamedFrom: (p) => (p === "new.ts" ? "old.ts" : undefined) },
		);
		expect(await readFile(env, { path: "new.ts", ref: "base" })).toMatchObject({
			error: "not_found",
		});
	});

	it("keeps not_found for the requested path when the renamed-from path is binary", async () => {
		const { env } = await setup(
			{ "old.bin": "ab\0cd" },
			{ second: { "old.bin": null, "new.ts": "content\n" } },
			{ renamedFrom: (p) => (p === "new.ts" ? "old.bin" : undefined) },
		);
		expect(await readFile(env, { path: "new.ts", ref: "base" })).toMatchObject({
			error: "not_found",
		});
	});

	it("keeps not_found for the requested path when the renamed-from path is a directory", async () => {
		const { env } = await setup(
			{ "d/a.txt": "x\n" },
			{},
			{ renamedFrom: (p) => (p === "new.ts" ? "d" : undefined) },
		);
		expect(await readFile(env, { path: "new.ts", ref: "base" })).toMatchObject({
			error: "not_found",
		});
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
		const { env } = await setup(
			{ "a.txt": "x\n" },
			{ gitlinks: { sub: "1".repeat(40) } },
		);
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

	it("returns fixed tool_failed text and keeps the original error only in detail", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const blobs: BlobReader = {
			read: async () => {
				throw new Error("Command failed: git -C /srv/secret/dir cat-file");
			},
		};
		const result = await readFile(
			{ ...env, blobs },
			{ path: "a.txt", ref: "head" },
		);
		expect(result).toEqual({
			error: "tool_failed",
			message: "reading the file failed",
			detail: "Command failed: git -C /srv/secret/dir cat-file",
		});
	});

	it("returns timeout when the reader's git child was killed", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const blobs: BlobReader = {
			read: async () => {
				throw Object.assign(new Error("timed out"), { killed: true });
			},
		};
		expect(
			await readFile({ ...env, blobs }, { path: "a.txt", ref: "head" }),
		).toMatchObject({
			error: "timeout",
			message: "reading the file timed out",
		});
	});

	it("rethrows the abort when the caller's signal has fired", async () => {
		const { env } = await setup({ "a.txt": "x\n" });
		const controller = new AbortController();
		const abortError = new Error("aborted");
		const blobs: BlobReader = {
			read: async () => {
				controller.abort();
				throw abortError;
			},
		};
		await expect(
			readFile(
				{ ...env, blobs, signal: controller.signal },
				{ path: "a.txt", ref: "head" },
			),
		).rejects.toBe(abortError);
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
			expect(read).toHaveBeenCalledWith("head", "a.txt", undefined);
		}
	});
});

describe("readFile input validation", () => {
	it.each([
		["missing path", { ref: "head" }, "bad_path"],
		["numeric path", { path: 5, ref: "head" }, "bad_path"],
		["unknown ref", { path: "a.txt", ref: "bogus" }, "bad_args"],
		["missing ref", { path: "a.txt" }, "bad_args"],
	])("returns %s as a ToolError without reading", async (_n, input, code) => {
		const read = vi.fn();
		const { env } = await setup({ "a.txt": "x\n" });
		const result = await readFile(
			{ ...env, blobs: { read } },
			input as unknown as ReadFileInput,
		);
		expect(result).toMatchObject({ error: code });
		expect(read).not.toHaveBeenCalled();
	});

	it("checks exclusion after normalizing the path", async () => {
		const read = vi.fn();
		const { env } = await setup(
			{ "a.txt": "x\n" },
			{},
			{ excluded: (p) => p === "secret.ts" },
		);
		const result = await readFile(
			{ ...env, blobs: { read } },
			{ path: "./secret.ts", ref: "head" },
		);
		expect(result).toMatchObject({ error: "excluded" });
		expect(read).not.toHaveBeenCalled();
	});

	it.each([
		{ around_line: 0 },
		{ around_line: 1.5 },
		{ limit: Number.NaN },
		{ window: 3 },
		{ around_line: 5, window: -1 },
		{ around_line: "5" },
		{ offset: "1" },
		{ limit: "5" },
		{ around_line: 0, offset: 1, limit: 5 },
		{ around_line: "5", offset: 0, limit: 65 },
		{ around_line: 5, window: -1, offset: 0, limit: 65 },
		{ around_line: 5, window: 1.5, limit: 65 },
	])("returns bad_args for %j", async (extra) => {
		const { env } = await setup({ "a.txt": numbered(20) });
		const result = await readFile(env, {
			path: "a.txt",
			ref: "head",
			...extra,
		} as unknown as ReadFileInput);
		expect(result).toMatchObject({ error: "bad_args" });
	});

	it("passes the abort signal to the blob reader", async () => {
		const read = vi.fn().mockResolvedValue({ kind: "missing" });
		const signal = new AbortController().signal;
		await readFile(
			{ blobs: { read }, ws: workspace(), signal },
			{ path: "a.txt", ref: "head" },
		);
		expect(read).toHaveBeenCalledWith("head", "a.txt", signal);
	});
});

describe("readFile around_line arithmetic", () => {
	const ns = async (extra: Partial<ReadFileInput>, lines = 300) => {
		const { env } = await setup({ "a.txt": numbered(lines) });
		const page = await readFile(env, {
			path: "a.txt",
			ref: "head",
			...extra,
		});
		if ("error" in page) throw new Error(page.message);
		return page.items.map((i) => i.n);
	};

	it("starts at line 1 for around_line 2 with window 5", async () => {
		expect(await ns({ around_line: 2, window: 5 })).toEqual([
			1, 2, 3, 4, 5, 6, 7,
		]);
	});

	it("returns exactly the target line for window 0", async () => {
		expect(await ns({ around_line: 5, window: 0 })).toEqual([5]);
	});

	it("uses the default window of 60 on each side", async () => {
		const got = await ns({ around_line: 100 });
		expect(got[0]).toBe(40);
		expect(got.at(-1)).toBe(160);
		expect(got).toHaveLength(121);
	});
});

describe("readFile real repository paths", () => {
	it("reads a path with dot segments and a space after normalizing it", async () => {
		const { env } = await setup({ "d/a b.txt": "spaced\n" });
		const page = await readFile(env, { path: "d/./a b.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("spaced");
	});

	it("reads a non-ASCII file name", async () => {
		const { env } = await setup({ "é.txt": "accent\n" });
		const page = await readFile(env, { path: "é.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("accent");
	});

	it("reads a file name containing a colon", async () => {
		const { env } = await setup({ "x:y.txt": "colon\n" });
		const page = await readFile(env, { path: "x:y.txt", ref: "head" });
		if ("error" in page) throw new Error(page.message);
		expect(page.items[0]?.text).toBe("colon");
	});

	it("returns a committed symlink as its target text, never the target's content", async () => {
		const { env } = await setup(
			{ "real.txt": "REAL CONTENT\n" },
			{ symlinks: { "link.txt": "real.txt", "out.txt": "/etc/hosts" } },
		);
		const link = await readFile(env, { path: "link.txt", ref: "head" });
		const out = await readFile(env, { path: "out.txt", ref: "head" });
		if ("error" in link || "error" in out) throw new Error("read failed");
		expect(link.items.map((i) => i.text)).toEqual(["real.txt"]);
		expect(out.items.map((i) => i.text)).toEqual(["/etc/hosts"]);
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

	it("returns exactly 163 lines of 400 bytes under the 64 KiB cap", async () => {
		const wide = `${Array.from({ length: 500 }, () => "x".repeat(400)).join("\n")}\n`;
		const { env } = await setup({ "wide.txt": wide });
		const page = await readFile(env, {
			path: "wide.txt",
			ref: "head",
			limit: 500,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.returned).toBe(163);
		expect(page.next_offset).toBe(163);
	});

	it("counts bytes, not characters, for multibyte lines", async () => {
		const wide = `${Array.from({ length: 200 }, () => "é".repeat(500)).join("\n")}\n`;
		const { env } = await setup({ "wide.txt": wide });
		const page = await readFile(env, {
			path: "wide.txt",
			ref: "head",
			limit: 200,
		});
		if ("error" in page) throw new Error(page.message);
		expect(page.returned).toBe(65);
		expect(page.next_offset).toBe(65);
	});
});

describe("readFile on newline-heavy files", () => {
	it("pages a 2 MiB file of newlines without returning more than one page", async () => {
		const blobs: BlobReader = {
			read: async () => ({
				kind: "text",
				text: "\n".repeat(2_097_152),
				bytes: 2_097_152,
			}),
		};
		const page = await readFile(
			{ blobs, ws: workspace() },
			{ path: "n.txt", ref: "head", offset: 1_000_000 },
		);
		expect(page).toMatchObject({
			total: 2_097_152,
			offset: 1_000_000,
			returned: 120,
			next_offset: 1_000_120,
		});
		expect((page as { items: { n: number }[] }).items[0]?.n).toBe(1_000_001);
	});
});

describe("readFile sensitive paths", () => {
	it("refuses a sensitive path without returning content", async () => {
		const { env } = await setup({ ".env": "TOKEN=abc\n", "env.ts": "x\n" });
		const nested = await readFile(env, { path: "apps/.env", ref: "head" });
		expect(nested).toEqual({
			error: "excluded",
			message: "path is excluded from this review",
		});
		const direct = await readFile(env, { path: ".env", ref: "head" });
		expect("error" in direct && direct.error).toBe("excluded");
		const fine = await readFile(env, { path: "env.ts", ref: "head" });
		expect("error" in fine).toBe(false);
	});

	it("refuses a normally named file that contains a private key block", async () => {
		const { env } = await setup({
			"notes.txt": "intro\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n",
		});
		const result = await readFile(env, { path: "notes.txt", ref: "head" });
		expect(result).toEqual({
			error: "excluded",
			message: "path is excluded from this review",
		});
	});

	it("returns no text for a BOM-marked UTF-16 file holding a private key", async () => {
		const pem = "-----BEGIN RSA PRIVATE KEY-----\nAAAA\n";
		const { env } = await setup({
			"config.txt": Buffer.concat([
				Buffer.from([0xff, 0xfe]),
				Buffer.from(pem, "utf16le"),
			]),
		});
		const result = await readFile(env, { path: "config.txt", ref: "head" });
		expect("error" in result && result.error).toBe("binary");
	});

	it("refuses ref base for a sensitive path", async () => {
		const { env } = await setup({ id_rsa: "KEY\n" });
		const result = await readFile(env, { path: "id_rsa", ref: "base" });
		expect("error" in result && result.error).toBe("excluded");
	});

	it("refuses a sensitive rename source without reading it", async () => {
		const reads: string[] = [];
		const blobs: BlobReader = {
			read: async (_ref, path) => {
				reads.push(path);
				return path === ".env"
					? { kind: "text", text: "TOKEN=abc\n", bytes: 10 }
					: { kind: "missing" };
			},
		};
		const result = await readFile(
			{
				blobs,
				ws: workspace({
					renamedFrom: (p) => (p === "config.txt" ? ".env" : undefined),
				}),
			},
			{ path: "config.txt", ref: "base" },
		);
		expect("error" in result && result.error).toBe("excluded");
		expect(reads).toEqual(["config.txt"]);
	});

	it("pins symlink-as-text: a symlink to a sensitive file reads as its target path, never its content", async () => {
		const { env } = await setup(
			{ ".env": "TOKEN=abc\n" },
			{ symlinks: { "link.txt": ".env" } },
		);
		const link = await readFile(env, { path: "link.txt", ref: "head" });
		if ("error" in link) throw new Error(link.message);
		expect(link.items.map((i) => i.text)).toEqual([".env"]);
	});
});
