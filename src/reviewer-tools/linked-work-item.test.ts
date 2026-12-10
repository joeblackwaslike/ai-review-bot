import { beforeEach, describe, expect, it } from "vitest";
import type { GithubPort, IssueSummary } from "./github-port.js";
import {
	type LinkedWorkItemResult,
	runLinkedWorkItem,
} from "./linked-work-item.js";
import type { BlobReader } from "./types.js";

const closing = (issues: IssueSummary[], over = {}) => ({
	issues,
	truncated: false,
	omitted: 0,
	...over,
});

const issue = (over: Partial<IssueSummary> = {}): IssueSummary => ({
	kind: "closing_issue",
	ref: "#7",
	title: "Add retries",
	body: "body",
	labels: ["bug"],
	...over,
});

function port(over: Partial<GithubPort> = {}): GithubPort {
	return {
		checkRuns: async () => ({ runs: [], total: 0 }),
		annotations: async () => ({ items: [], full: false }),
		closingIssues: async () => closing([]),
		issue: async () => undefined,
		...over,
	};
}

const reads: string[] = [];

function blobs(
	files: Record<string, string>,
	headFiles: Record<string, string> = {},
): BlobReader {
	return {
		read: async (ref, path) => {
			reads.push(`${ref}:${path}`);
			const text = ref === "base" ? files[path] : headFiles[path];
			return text === undefined
				? { kind: "missing" }
				: { kind: "text", text, bytes: text.length };
		},
	};
}

const pr = (
	over: Partial<{ title: string; body: string; branch: string }> = {},
) => ({
	title: "t",
	body: "",
	branch: "main",
	headSha: "abc",
	...over,
});

const run = (
	github: GithubPort,
	prOver = {},
	files: Record<string, string> = {},
	headFiles: Record<string, string> = {},
) =>
	runLinkedWorkItem({
		github,
		pr: pr(prOver),
		blobs: blobs(files, headFiles),
	}) as Promise<LinkedWorkItemResult>;

describe("runLinkedWorkItem", () => {
	beforeEach(() => {
		reads.length = 0;
	});

	it("returns no work items when nothing is linked", async () => {
		const out = await run(port());
		expect(out.work_items).toEqual([]);
	});

	it("lists closing issues first with title, labels and body", async () => {
		const out = await run(
			port({ closingIssues: async () => closing([issue()]) }),
		);
		expect(out.work_items[0]).toMatchObject({
			kind: "closing_issue",
			ref: "#7",
			title: "Add retries",
			labels: ["bug"],
		});
	});

	it("resolves Fixes #n references in the body and skips ones already listed as closing", async () => {
		const asked: string[] = [];
		const github = port({
			closingIssues: async () => closing([issue({ ref: "#7" })]),
			issue: async (ref) => {
				asked.push(ref);
				return issue({ kind: "referenced_issue", ref, title: `T${ref}` });
			},
		});
		const out = await run(github, { body: "Fixes #7 and closes #9, see #11" });
		expect(asked).toEqual(["#9"]);
		expect(out.work_items.map((w) => w.ref)).toEqual(["#7", "#9"]);
	});

	it("looks up at most 5 referenced issues", async () => {
		let calls = 0;
		const github = port({
			issue: async () => {
				calls += 1;
				return undefined;
			},
		});
		const body = Array.from({ length: 50 }, (_, i) => `Fixes #${i + 1}`).join(
			"\n",
		);
		const out = await run(github, { body });
		expect(calls).toBe(5);
		expect(out.truncated).toBe(true);
	});

	it("stops looking up issues once the signal is aborted", async () => {
		const controller = new AbortController();
		let calls = 0;
		const github = port({
			issue: async () => {
				calls += 1;
				controller.abort();
				return undefined;
			},
		});
		const out = await runLinkedWorkItem({
			github,
			pr: pr({ body: "Fixes #1\nFixes #2\nFixes #3" }),
			blobs: blobs({}),
			signal: controller.signal,
		});
		expect(calls).toBe(1);
		expect(out.truncated).toBe(true);
	});

	it("skips a spec path whose blob is binary, oversize or unreadable", async () => {
		const reader: BlobReader = {
			read: async (_ref, path) => {
				if (path.endsWith("bin.md")) return { kind: "binary" };
				if (path.endsWith("big.md")) return { kind: "too_large", bytes: 9e9 };
				throw new Error("read failed");
			},
		};
		const out = await runLinkedWorkItem({
			github: port(),
			pr: pr({
				body: "docs/specs/bin.md docs/specs/big.md docs/specs/boom.md",
			}),
			blobs: reader,
		});
		expect(out.work_items).toEqual([]);
		expect(out.skipped).toEqual([
			{ path: "docs/specs/bin.md", reason: "binary" },
			{ path: "docs/specs/big.md", reason: "too_large" },
			{ path: "docs/specs/boom.md", reason: "unreadable" },
		]);
	});

	it("lets an abort during a spec read propagate", async () => {
		const controller = new AbortController();
		const reader: BlobReader = {
			read: async () => {
				controller.abort();
				throw controller.signal.reason;
			},
		};
		await expect(
			runLinkedWorkItem({
				github: port(),
				pr: pr({ body: "docs/specs/a.md" }),
				blobs: reader,
				signal: controller.signal,
			}),
		).rejects.toBeDefined();
	});

	it("reports a swallowed GitHub failure with status and message only", async () => {
		const reports: string[] = [];
		const github = port({
			closingIssues: async () => {
				throw Object.assign(new Error("Bad credentials"), { status: 401 });
			},
		});
		await runLinkedWorkItem({
			github,
			pr: pr(),
			blobs: blobs({}),
			report: (d) => reports.push(d),
		});
		expect(reports).toEqual(["401 Bad credentials"]);
	});

	it("ignores cross-repository references", async () => {
		const asked: string[] = [];
		const github = port({
			issue: async (ref) => {
				asked.push(ref);
				return undefined;
			},
		});
		await run(github, { body: "Fixes other/repo#4" });
		expect(asked).toEqual([]);
	});

	it("finds a beads id in the title, the body or the branch name", async () => {
		const a = await run(port(), { title: "feat: x (ai-review-bot-t0c.45)" });
		const b = await run(port(), { body: "tracks ai-review-bot-9nv" });
		const c = await run(port(), { branch: "feat/ai-review-bot-gm2e-sandbox" });
		expect(a.work_items[0]).toMatchObject({
			kind: "beads",
			ref: "ai-review-bot-t0c.45",
		});
		expect(b.work_items[0]).toMatchObject({
			kind: "beads",
			ref: "ai-review-bot-9nv",
		});
		expect(c.work_items[0]).toMatchObject({
			kind: "beads",
			ref: "ai-review-bot-gm2e",
		});
	});

	it("does not treat ordinary hyphenated words as beads ids", async () => {
		const out = await run(port(), {
			title: "pre-commit utf-8 re-run for gpt-4o sha-256 es-2022 fix-123",
			body: "v2-beta1 and e2e-test1",
		});
		expect(out.work_items).toEqual([]);
	});

	it("reads a spec path from the body when it exists at base", async () => {
		const out = await run(
			port(),
			{ body: "Spec: docs/superpowers/specs/2026-12-08-x-design.md" },
			{
				"docs/superpowers/specs/2026-12-08-x-design.md": "# X design\n\ntext\n",
			},
		);
		expect(out.work_items[0]).toMatchObject({
			kind: "spec",
			ref: "docs/superpowers/specs/2026-12-08-x-design.md",
			title: "X design",
		});
		expect(out.items).toEqual([
			{
				path: "docs/superpowers/specs/2026-12-08-x-design.md",
				line: 1,
				end: 3,
			},
		]);
	});

	it("ends the spec range at the last line of the capped body", async () => {
		const text = `# Big\n${"line of spec text\n".repeat(2000)}`;
		const out = await run(
			port(),
			{ body: "Spec: docs/specs/big.md" },
			{
				"docs/specs/big.md": text,
			},
		);
		const body = out.work_items[0]?.body ?? "";
		expect(out.work_items[0]?.truncated).toBe(true);
		expect(out.items).toEqual([
			{
				path: "docs/specs/big.md",
				line: 1,
				end: body.replace(/\n$/, "").split("\n").length,
			},
		]);
	});

	it("skips a spec path that does not exist at base", async () => {
		const out = await run(port(), {
			body: "Spec: docs/superpowers/specs/missing.md",
		});
		expect(out.work_items).toEqual([]);
		expect(reads).toEqual([
			"base:docs/superpowers/specs/missing.md",
			"head:docs/superpowers/specs/missing.md",
		]);
		expect(out.skipped).toEqual([
			{ path: "docs/superpowers/specs/missing.md", reason: "not_found" },
		]);
	});

	it("falls back to the head version of a spec the PR adds", async () => {
		const out = await run(
			port(),
			{ body: "Spec: docs/specs/new.md" },
			{},
			{ "docs/specs/new.md": "# New spec\n" },
		);
		expect(out.work_items[0]).toMatchObject({
			kind: "spec",
			ref: "docs/specs/new.md",
			title: "New spec",
			side: "head",
		});
		expect(out.skipped).toEqual([]);
	});

	it("prefers the base version of a spec over the head edit", async () => {
		const out = await run(
			port(),
			{ body: "Spec: docs/specs/s.md" },
			{ "docs/specs/s.md": "# Base\n" },
			{ "docs/specs/s.md": "# Head\n" },
		);
		expect(out.work_items[0]).toMatchObject({ title: "Base", side: "base" });
		expect(reads).toEqual(["base:docs/specs/s.md"]);
	});

	it("reads at most 5 spec paths from the body", async () => {
		const body = Array.from(
			{ length: 8 },
			(_, i) => `docs/specs/s${i}.md`,
		).join(" ");
		const out = await run(port(), { body });
		const paths = new Set(reads.map((r) => r.split(":")[1]));
		expect(paths.size).toBe(5);
		expect(out.truncated).toBe(true);
	});

	it("skips a reference GitHub does not have and notes it", async () => {
		const github = port({
			issue: async () => {
				throw Object.assign(new Error("Not Found"), { status: 404 });
			},
		});
		const out = await run(github, { body: "Fixes #3" });
		expect(out.unavailable).toBeUndefined();
		expect(out.notes).toEqual(["ref_not_found"]);
	});

	it("scans only the first 16 KB of the body and finishes fast on an adversarial one", async () => {
		const started = Date.now();
		const out = await run(port(), { body: "a/specs/".repeat(8000) });
		expect(Date.now() - started).toBeLessThan(500);
		expect(out.truncated).toBe(true);
	});

	it("finds a beads id in the branch name even when the body fills the 16 KB scan window", async () => {
		const out = await run(port(), {
			body: "x".repeat(20_000),
			branch: "feat/ai-review-bot-gm2e-sandbox",
		});
		expect(out.work_items[0]).toMatchObject({
			kind: "beads",
			ref: "ai-review-bot-gm2e",
		});
	});

	it("sets truncated when the title was cut", async () => {
		const out = await run(port(), { title: "t".repeat(20_000) });
		expect(out.truncated).toBe(true);
	});

	it("does not find a reference past the first 16 KB of the body", async () => {
		const asked: string[] = [];
		const github = port({
			issue: async (ref) => {
				asked.push(ref);
				return undefined;
			},
		});
		await run(github, { body: `${"x".repeat(17_000)} Fixes #9` });
		expect(asked).toEqual([]);
	});

	it("keeps at most 20 acceptance criteria", async () => {
		const body = Array.from({ length: 21 }, (_, i) => `- [ ] item ${i}`).join(
			"\n",
		);
		const out = await run(
			port({ closingIssues: async () => closing([issue({ body })]) }),
		);
		expect(out.work_items[0]?.acceptance).toHaveLength(20);
	});

	it("counts closing issues from other repositories and flags a further page", async () => {
		const github = port({
			closingIssues: async () =>
				closing([issue()], { truncated: true, omitted: 2 }),
		});
		const out = await run(github);
		expect(out.closing_issues_omitted).toBe(2);
		expect(out.truncated).toBe(true);
	});

	it("orders sources closing issue, referenced issue, beads id, then spec", async () => {
		const github = port({
			closingIssues: async () => closing([issue({ ref: "#1" })]),
			issue: async (ref) => issue({ kind: "referenced_issue", ref }),
		});
		const out = await run(
			github,
			{
				title: "x ai-review-bot-t0c",
				body: "Fixes #2 docs/plans/p.md",
			},
			{ "docs/plans/p.md": "# P\n" },
		);
		expect(out.work_items.map((w) => w.kind)).toEqual([
			"closing_issue",
			"referenced_issue",
			"spec",
		]);
	});

	it("returns at most 3 work items", async () => {
		const github = port({
			closingIssues: async () =>
				closing([1, 2, 3, 4, 5].map((n) => issue({ ref: `#${n}` }))),
		});
		const out = await run(github);
		expect(out.work_items).toHaveLength(3);
		expect(out.truncated).toBe(true);
	});

	it("parses task-list acceptance criteria from the body", async () => {
		const github = port({
			closingIssues: async () =>
				closing([
					issue({
						body: "Intro\n- [ ] handles empty\n- [x] logs errors\n* [ ] third\nnot a task",
					}),
				]),
		});
		const out = await run(github);
		expect(out.work_items[0]?.acceptance).toEqual([
			{ text: "handles empty", done: false },
			{ text: "logs errors", done: true },
			{ text: "third", done: false },
		]);
	});

	it("caps each body at 6 KB", async () => {
		const github = port({
			closingIssues: async () => closing([issue({ body: "x".repeat(20_000) })]),
		});
		const out = await run(github);
		expect(Buffer.byteLength(out.work_items[0]?.body ?? "")).toBe(6144);
		expect(out.work_items[0]?.truncated).toBe(true);
	});

	it("returns an unavailable result when the port throws", async () => {
		const github = port({
			closingIssues: async () => {
				throw new Error("bad credentials");
			},
		});
		const out = await runLinkedWorkItem({
			github,
			pr: pr(),
			blobs: blobs({}),
		});
		expect(out).toMatchObject({ unavailable: true, work_items: [] });
	});

	it("keeps local sources when only the issue lookup fails", async () => {
		const github = port({
			issue: async () => {
				throw new Error("nope");
			},
		});
		const out = await run(github, {
			body: "Fixes #3",
			title: "ai-review-bot-t0c",
		});
		expect(out.work_items.map((w) => w.kind)).toEqual(["beads"]);
		expect(out.unavailable).toBe(true);
	});
});
