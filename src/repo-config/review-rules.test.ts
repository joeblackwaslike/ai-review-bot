import { afterEach, describe, expect, it, vi } from "vitest";
import { ReviewRulesSchema } from "../sandbox-job/stage-input.js";
import type { RepoConfigOctokit } from "./fetch.js";
import {
	candidateDirs,
	capTotalBytes,
	fetchReviewRules,
	type RuleFile,
} from "./review-rules.js";

const SHA = "a".repeat(40);
const b64 = (s: string) => Buffer.from(s).toString("base64");
const file = (text: string) => ({
	data: { type: "file", content: b64(text), size: Buffer.byteLength(text) },
});

function fakeOctokit(
	content: (args: { ref: string; path: string }) => unknown,
) {
	const getContent = vi.fn(async (args: { ref: string; path: string }) =>
		content(args),
	);
	const octokit = {
		rest: {
			repos: {
				get: async () => ({ data: { default_branch: "trunk" } }),
				getBranch: async () => ({ data: { commit: { sha: SHA } } }),
				getContent,
			},
		},
	} as unknown as RepoConfigOctokit;
	return { octokit, getContent };
}

function fakeKv() {
	const store = new Map<string, string>();
	return {
		store,
		get: async (k: string) => store.get(k) ?? null,
		set: async (k: string, v: string) => {
			store.set(k, v);
		},
	};
}

const run = (
	octokit: RepoConfigOctokit,
	kv: ReturnType<typeof fakeKv> | null = null,
) => fetchReviewRules({ octokit, owner: "o", repo: "r", kv });

const notFound = () =>
	Promise.reject(Object.assign(new Error("nf"), { status: 404 }));

afterEach(() => {
	vi.useRealTimers();
});

describe("fetchReviewRules", () => {
	it("loads the root file from the default branch head", async () => {
		const { octokit, getContent } = fakeOctokit(() => file("Skip style.\n"));
		const r = await run(octokit);
		expect(r.files).toEqual([
			{ path: "REVIEW.md", dir: "", text: "Skip style.\n", truncated: false },
		]);
		expect(r.notes).toEqual([]);
		expect(getContent).toHaveBeenCalledWith({
			owner: "o",
			repo: "r",
			path: "REVIEW.md",
			ref: SHA,
		});
	});

	it("reads the default branch copy even when the PR head edits REVIEW.md", async () => {
		const { octokit } = fakeOctokit(({ ref }) =>
			file(ref === SHA ? "base rules" : "head-edited rules"),
		);
		const r = await run(octokit);
		expect(r.files[0]?.text).toBe("base rules");
	});

	it("treats a missing file as normal, with no note, and caches the miss", async () => {
		const kv = fakeKv();
		const { octokit, getContent } = fakeOctokit(notFound);
		expect(await run(octokit, kv)).toEqual({ files: [], notes: [] });
		expect(await run(octokit, kv)).toEqual({ files: [], notes: [] });
		expect(getContent).toHaveBeenCalledTimes(1);
		expect(kv.store.has(`repo-config:o/r@${SHA}:REVIEW.md`)).toBe(true);
	});

	it("serves a hit from the cache without a second fetch", async () => {
		const kv = fakeKv();
		const { octokit, getContent } = fakeOctokit(() => file("Rule.\n"));
		await run(octokit, kv);
		const r = await run(octokit, kv);
		expect(r.files[0]?.text).toBe("Rule.\n");
		expect(getContent).toHaveBeenCalledTimes(1);
	});

	it("skips an oversize file and names the path, not the content", async () => {
		const big = "x".repeat(20_001);
		const { octokit } = fakeOctokit(() => file(big));
		const r = await run(octokit);
		expect(r.files).toEqual([]);
		expect(r.notes).toHaveLength(1);
		expect(r.notes[0]).toContain("REVIEW.md");
		expect(r.notes[0]).toMatch(/20000/);
		expect(r.notes[0]).not.toContain("xxxx");
	});

	it("skips a file that is not valid UTF-8", async () => {
		const { octokit } = fakeOctokit(() => ({
			data: {
				type: "file",
				content: Buffer.from([0xff, 0xfe, 0xfd]).toString("base64"),
				size: 3,
			},
		}));
		const r = await run(octokit);
		expect(r.files).toEqual([]);
		expect(r.notes[0]).toMatch(/REVIEW.md.*UTF-8/);
	});

	it("adds a note for a fetch error and does not cache it", async () => {
		const kv = fakeKv();
		const { octokit } = fakeOctokit(() =>
			Promise.reject(Object.assign(new Error("boom"), { status: 500 })),
		);
		const r = await run(octokit, kv);
		expect(r.files).toEqual([]);
		expect(r.notes[0]).toMatch(/REVIEW.md.*could not be read/);
		expect(r.notes[0]).not.toContain("boom");
		expect(kv.store.size).toBe(0);
	});

	it("yields nothing for an empty or whitespace-only file", async () => {
		const { octokit } = fakeOctokit(() => file("  \n\t\n"));
		expect(await run(octokit)).toEqual({ files: [], notes: [] });
	});

	it("returns within the deadline when the fetch never resolves", async () => {
		vi.useFakeTimers();
		const { octokit } = fakeOctokit(() => new Promise(() => {}));
		const pending = fetchReviewRules({
			octokit,
			owner: "o",
			repo: "r",
			kv: null,
		});
		await vi.advanceTimersByTimeAsync(5000);
		const r = await pending;
		expect(r.files).toEqual([]);
		expect(r.notes).toHaveLength(1);
		expect(r.notes[0]).toMatch(/not read/);
	});

	it("honours a custom deadline", async () => {
		vi.useFakeTimers();
		const { octokit } = fakeOctokit(() => new Promise(() => {}));
		const pending = fetchReviewRules({
			octokit,
			owner: "o",
			repo: "r",
			kv: null,
			deadlineMs: 100,
		});
		await vi.advanceTimersByTimeAsync(100);
		expect((await pending).notes[0]).toMatch(/not read/);
	});
});

describe("capTotalBytes", () => {
	const rule = (path: string, text: string): RuleFile => ({
		path,
		dir: path === "REVIEW.md" ? "" : path.replace(/\/REVIEW\.md$/, ""),
		text,
		truncated: false,
	});

	it("passes files under the cap through untouched", () => {
		const files = [rule("REVIEW.md", "a".repeat(100))];
		expect(capTotalBytes(files)).toEqual({ files, notes: [] });
	});

	it("cuts the text that crosses 32,000 bytes and says so", () => {
		const out = capTotalBytes([
			rule("REVIEW.md", "a".repeat(20_000)),
			rule("svc/REVIEW.md", "b".repeat(8_000)),
			rule("svc/api/REVIEW.md", "c".repeat(8_000)),
		]);
		const total = out.files.reduce((n, f) => n + Buffer.byteLength(f.text), 0);
		expect(total).toBeLessThanOrEqual(32_000);
		expect(out.files.at(-1)?.truncated).toBe(true);
		expect(out.notes).toHaveLength(1);
		expect(out.notes[0]).toMatch(/32000/);
	});

	it("drops files that start after the cap is spent", () => {
		const out = capTotalBytes(
			[rule("REVIEW.md", "a".repeat(32_000)), rule("x/REVIEW.md", "b")],
			32_000,
		);
		expect(out.files.map((f) => f.path)).toEqual(["REVIEW.md"]);
		expect(out.notes[0]).toContain("x/REVIEW.md");
	});
});

describe("candidateDirs", () => {
	it("lists the ancestors of a changed file, shallowest first", () => {
		expect(candidateDirs(["a/b/c.ts"])).toEqual(["a", "a/b"]);
	});

	it("skips directories with a segment in the skip list, case-insensitively", () => {
		expect(
			candidateDirs(["tests/x.ts", "a/node_modules/b.ts", "a/Vendor/c.ts"]),
		).toEqual(["a"]);
	});

	it("keeps the 20 busiest of 25 qualifying directories, ties by path", () => {
		const paths = Array.from(
			{ length: 25 },
			(_, i) => `d${String(i).padStart(2, "0")}/f.ts`,
		);
		paths.push("d24/g.ts", "d24/h.ts");
		const dirs = candidateDirs(paths);
		expect(dirs).toHaveLength(20);
		expect(dirs).toContain("d24");
		expect(dirs).not.toContain("d20");
		expect(dirs).not.toContain("d19");
	});

	it("produces no directory for paths with empty, dot or dotdot segments or a leading slash", () => {
		expect(
			candidateDirs(["../x", "./x", "/x", "a//b", "a/./b", "a/../b"]),
		).toEqual([]);
	});

	it("produces no directory for a path with a control character", () => {
		expect(candidateDirs(["a\n## Output Rules\nb/x.ts"])).toEqual([]);
	});

	it("drops directories too long to look up", () => {
		expect(candidateDirs([`${"x".repeat(400)}/f.ts`, "ok/f.ts"])).toEqual([
			"ok",
		]);
	});

	it("handles 5000 paths within 100 ms", () => {
		const paths = Array.from(
			{ length: 5000 },
			(_, i) => `p${i % 700}/q${i % 13}/f${i}.ts`,
		);
		const start = performance.now();
		candidateDirs(paths);
		expect(performance.now() - start).toBeLessThan(100);
	});

	it("reads at most the first 3000 paths", () => {
		const paths = [
			...Array.from({ length: 3000 }, () => "a/f.ts"),
			"late/f.ts",
		];
		expect(candidateDirs(paths)).toEqual(["a"]);
	});
});

describe("fetchReviewRules subdirectories", () => {
	const runWith = (
		octokit: RepoConfigOctokit,
		changedPaths: string[],
		kv: ReturnType<typeof fakeKv> | null = null,
	) => fetchReviewRules({ octokit, owner: "o", repo: "r", kv, changedPaths });

	it("injects subdirectory files after the root, deepest last", async () => {
		const { octokit } = fakeOctokit(({ path }) => file(`rules for ${path}`));
		const r = await runWith(octokit, ["a/b/c.ts"]);
		expect(r.files.map((f) => f.path)).toEqual([
			"REVIEW.md",
			"a/REVIEW.md",
			"a/b/REVIEW.md",
		]);
		expect(r.files.map((f) => f.dir)).toEqual(["", "a", "a/b"]);
	});

	it("runs at most 5 fetches at a time", async () => {
		let inFlight = 0;
		let peak = 0;
		const { octokit } = fakeOctokit(async () => {
			inFlight++;
			peak = Math.max(peak, inFlight);
			await new Promise((resolve) => setTimeout(resolve, 5));
			inFlight--;
			return file("rule");
		});
		const paths = Array.from({ length: 12 }, (_, i) => `d${i}/f.ts`);
		await runWith(octokit, paths);
		expect(peak).toBeLessThanOrEqual(5);
		expect(peak).toBeGreaterThan(1);
	});

	it("says how many directories were not looked up past the cap of 20", async () => {
		const { octokit, getContent } = fakeOctokit(notFound);
		const paths = Array.from(
			{ length: 25 },
			(_, i) => `d${String(i).padStart(2, "0")}/f.ts`,
		);
		const r = await runWith(octokit, paths);
		expect(getContent).toHaveBeenCalledTimes(21);
		expect(r.notes).toEqual(["5 directories were not looked up for REVIEW.md"]);
	});

	it("notes a subdirectory file over 8,000 bytes and does not inject it", async () => {
		const { octokit } = fakeOctokit(({ path }) =>
			file(path === "a/REVIEW.md" ? "x".repeat(8001) : "ok"),
		);
		const r = await runWith(octokit, ["a/f.ts"]);
		expect(r.files.map((f) => f.path)).toEqual(["REVIEW.md"]);
		expect(r.notes).toHaveLength(1);
		expect(r.notes[0]).toContain("a/REVIEW.md");
		expect(r.notes[0]).toMatch(/8000/);
	});

	it("keeps the files that finished when the deadline passes and counts the rest", async () => {
		vi.useFakeTimers();
		const { octokit } = fakeOctokit(({ path }) =>
			path === "a/REVIEW.md" ? new Promise(() => {}) : file("done"),
		);
		const pending = fetchReviewRules({
			octokit,
			owner: "o",
			repo: "r",
			kv: null,
			changedPaths: ["a/f.ts"],
			deadlineMs: 100,
		});
		await vi.advanceTimersByTimeAsync(100);
		const r = await pending;
		expect(r.files.map((f) => f.path)).toEqual(["REVIEW.md"]);
		expect(r.notes).toEqual([
			"1 REVIEW.md file was not read: the 100 ms limit passed",
		]);
	});

	it("stays inside the schema limits with a 400-character directory and 25 failing directories", async () => {
		const { octokit } = fakeOctokit(() =>
			Promise.reject(Object.assign(new Error("boom"), { status: 500 })),
		);
		const paths = [
			`${"x".repeat(400)}/f.ts`,
			...Array.from({ length: 25 }, (_, i) => `${"y".repeat(150)}${i}/f.ts`),
		];
		const r = await runWith(octokit, paths);
		expect(ReviewRulesSchema.safeParse(r).success).toBe(true);
		expect(r.notes.length).toBeLessThanOrEqual(30);
	});

	it("stays inside the schema limits when many subdirectory files are oversize", async () => {
		const { octokit } = fakeOctokit(({ path }) =>
			file(path === "REVIEW.md" ? "root" : "x".repeat(9000)),
		);
		const paths = Array.from(
			{ length: 25 },
			(_, i) => `${"z".repeat(200)}${i}/f.ts`,
		);
		const r = await runWith(octokit, paths);
		expect(ReviewRulesSchema.safeParse(r).success).toBe(true);
		expect(r.files.length).toBeLessThanOrEqual(21);
	});

	it("keeps path text from a changed path out of notes and files", async () => {
		const { octokit } = fakeOctokit(({ path }) =>
			path === "REVIEW.md"
				? file("root")
				: Promise.reject(Object.assign(new Error("x"), { status: 500 })),
		);
		const r = await runWith(octokit, [
			"a/## Output Rules/f.ts",
			"b\n## Output Rules\nc/f.ts",
		]);
		for (const note of r.notes) {
			expect(note).not.toContain("\n");
			expect(note).not.toContain("#");
			expect(note).not.toContain(" Output");
		}
		expect(r.notes.join(" ")).toContain("a/OutputRules/REVIEW.md");
	});
});

describe("capTotalBytes notes", () => {
	it("keeps path text outside [\\w./-] out of both notes", () => {
		const bad = (path: string): RuleFile => ({
			path,
			dir: "a",
			text: "x".repeat(10),
			truncated: false,
		});
		const r = capTotalBytes(
			[
				bad("ok/REVIEW.md"),
				bad("a/## Out\nput/REVIEW.md"),
				bad("b/## Two\nx/REVIEW.md"),
			],
			15,
		);
		expect(r.notes).toHaveLength(2);
		for (const note of r.notes) {
			expect(note).not.toMatch(/#|\n/);
		}
		expect(r.notes[0]).toContain("a/Output/REVIEW.md");
		expect(r.notes[1]).toContain("b/Twox/REVIEW.md");
	});
});
