import { describe, expect, it } from "vitest";
import type { GithubPort, IssueSummary } from "./github-port.js";
import {
	type LinkedWorkItemResult,
	runLinkedWorkItem,
} from "./linked-work-item.js";
import type { BlobReader } from "./types.js";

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
		checkRuns: async () => [],
		annotations: async () => [],
		closingIssues: async () => [],
		issue: async () => undefined,
		...over,
	};
}

function blobs(files: Record<string, string>): BlobReader {
	return {
		read: async (ref, path) => {
			const text = ref === "base" ? files[path] : undefined;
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
) =>
	runLinkedWorkItem({
		github,
		pr: pr(prOver),
		blobs: blobs(files),
	}) as Promise<LinkedWorkItemResult>;

describe("runLinkedWorkItem", () => {
	it("returns no work items when nothing is linked", async () => {
		const out = await run(port());
		expect(out.work_items).toEqual([]);
	});

	it("lists closing issues first with title, labels and body", async () => {
		const out = await run(port({ closingIssues: async () => [issue()] }));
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
			closingIssues: async () => [issue({ ref: "#7" })],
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
		await run(github, { body });
		expect(calls).toBeLessThanOrEqual(5);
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
		await runLinkedWorkItem({
			github,
			pr: pr({ body: "Fixes #1\nFixes #2\nFixes #3" }),
			blobs: blobs({}),
			signal: controller.signal,
		});
		expect(calls).toBe(1);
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
			{ path: "docs/superpowers/specs/2026-12-08-x-design.md" },
		]);
	});

	it("skips a spec path that does not exist at base", async () => {
		const out = await run(port(), {
			body: "Spec: docs/superpowers/specs/missing.md",
		});
		expect(out.work_items).toEqual([]);
	});

	it("orders sources closing issue, referenced issue, beads id, then spec", async () => {
		const github = port({
			closingIssues: async () => [issue({ ref: "#1" })],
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
				[1, 2, 3, 4, 5].map((n) => issue({ ref: `#${n}` })),
		});
		const out = await run(github);
		expect(out.work_items).toHaveLength(3);
		expect(out.truncated).toBe(true);
	});

	it("parses task-list acceptance criteria from the body", async () => {
		const github = port({
			closingIssues: async () => [
				issue({
					body: "Intro\n- [ ] handles empty\n- [x] logs errors\n* [ ] third\nnot a task",
				}),
			],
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
			closingIssues: async () => [issue({ body: "x".repeat(20_000) })],
		});
		const out = await run(github);
		expect(
			Buffer.byteLength(out.work_items[0]?.body ?? ""),
		).toBeLessThanOrEqual(6144);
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
	});
});
