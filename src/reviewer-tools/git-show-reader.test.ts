import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";

const MAX_BYTES = 2 * 1024 * 1024;
const dirs: string[] = [];

afterEach(async () => {
	vi.unstubAllEnvs();
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

async function reader(files: Record<string, string | Buffer>) {
	const repo = await makeFixtureRepo(files);
	dirs.push(repo.dir);
	return { repo, blobs: gitShowReader(repo.dir, repo) };
}

describe("gitShowReader failures", () => {
	it("reports a path absent from the commit as missing", async () => {
		const { blobs } = await reader({ "a.txt": "x\n" });
		expect(await blobs.read("head", "nope.txt")).toEqual({ kind: "missing" });
	});

	it("throws when the repository directory does not exist", async () => {
		const repo = await makeFixtureRepo({ "a.txt": "x\n" });
		dirs.push(repo.dir);
		const blobs = gitShowReader(join(repo.dir, "gone"), repo);
		await expect(blobs.read("head", "a.txt")).rejects.toThrow();
	});

	it("throws when the commit is not in the object store", async () => {
		const repo = await makeFixtureRepo({ "a.txt": "x\n" });
		dirs.push(repo.dir);
		const blobs = gitShowReader(repo.dir, {
			baseSha: repo.baseSha,
			headSha: "0".repeat(40),
		});
		await expect(blobs.read("head", "a.txt")).rejects.toThrow();
	});
});

describe("gitShowReader arguments", () => {
	it.each([
		"",
		"abc",
		"HEAD",
		`${"a".repeat(39)}g`,
		"A".repeat(40),
		"a".repeat(65),
	])("rejects the sha %j when constructing", (sha) => {
		const ok = "a".repeat(40);
		expect(() => gitShowReader("/x", { baseSha: sha, headSha: ok })).toThrow(
			/sha/i,
		);
		expect(() => gitShowReader("/x", { baseSha: ok, headSha: sha })).toThrow(
			/sha/i,
		);
	});

	it("accepts 64-character object ids", () => {
		const sha = "b".repeat(64);
		expect(() =>
			gitShowReader("/x", { baseSha: sha, headSha: sha }),
		).not.toThrow();
	});

	it("throws on a ref other than base or head", async () => {
		const { blobs } = await reader({ "a.txt": "x\n" });
		await expect(blobs.read("main" as "head", "a.txt")).rejects.toThrow(/ref/);
	});
});

describe("gitShowReader blob classification", () => {
	it("reports a gitlink whose commit is not in this object store as a submodule", async () => {
		const repo = await makeFixtureRepo(
			{ "a.txt": "x\n" },
			{ gitlinks: { sub: "1".repeat(40) } },
		);
		dirs.push(repo.dir);
		const blobs = gitShowReader(repo.dir, repo);
		expect(await blobs.read("head", "sub")).toEqual({ kind: "submodule" });
		expect(await blobs.read("head", "sub/inner.txt")).toEqual({
			kind: "missing",
		});
	});

	it.each([7999, 8001])("treats a NUL at byte %i as binary", async (at) => {
		const buf = Buffer.alloc(at + 1, "a");
		buf[at] = 0;
		const { blobs } = await reader({ "b.bin": buf });
		expect(await blobs.read("head", "b.bin")).toEqual({ kind: "binary" });
	});

	it("reads a UTF-8 byte order mark file as text", async () => {
		const { blobs } = await reader({
			"bom.txt": Buffer.concat([
				Buffer.from([0xef, 0xbb, 0xbf]),
				Buffer.from("hi\n"),
			]),
		});
		expect(await blobs.read("head", "bom.txt")).toMatchObject({ kind: "text" });
	});

	it("reads a blob of exactly the size cap as text", async () => {
		const { blobs } = await reader({ "max.txt": "x".repeat(MAX_BYTES) });
		expect(await blobs.read("head", "max.txt")).toMatchObject({
			kind: "text",
			bytes: MAX_BYTES,
		});
	});

	it("reports a blob one byte over the size cap as too_large", async () => {
		const { blobs } = await reader({ "big.txt": "x".repeat(MAX_BYTES + 1) });
		expect(await blobs.read("head", "big.txt")).toEqual({
			kind: "too_large",
			bytes: MAX_BYTES + 1,
		});
	});
});

describe("gitShowReader cancellation", () => {
	async function fakeSlowGit() {
		const bin = await mkdtemp(join(tmpdir(), "fake-git-"));
		dirs.push(bin);
		const pidFile = join(bin, "pid");
		const script = join(bin, "git");
		await writeFile(
			script,
			`#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 60\n`,
		);
		await chmod(script, 0o755);
		vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
		return pidFile;
	}

	it("rejects when the signal is already aborted", async () => {
		const { blobs } = await reader({ "a.txt": "x\n" });
		await expect(
			blobs.read("head", "a.txt", AbortSignal.abort()),
		).rejects.toThrow();
	});

	it("kills a running git child when the signal aborts", async () => {
		const repo = await makeFixtureRepo({ "a.txt": "x\n" });
		dirs.push(repo.dir);
		const blobs = gitShowReader(repo.dir, repo);
		const pidFile = await fakeSlowGit();
		const controller = new AbortController();
		const pending = blobs.read("head", "a.txt", controller.signal);
		const assertion = expect(pending).rejects.toThrow();
		const pid = await vi.waitFor(async () => {
			const value = Number((await readFile(pidFile, "utf8")).trim());
			if (!value) throw new Error("child not started");
			return value;
		});
		controller.abort();
		await assertion;
		await vi.waitFor(() => {
			expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
		});
	});
});
