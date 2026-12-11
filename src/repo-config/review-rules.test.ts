import { afterEach, describe, expect, it, vi } from "vitest";
import type { RepoConfigOctokit } from "./fetch.js";
import {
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
