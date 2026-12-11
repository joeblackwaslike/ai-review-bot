import { describe, expect, it } from "vitest";
import type { AppConfig } from "../config.js";
import type { ReviewRunMessage } from "../scheduler.js";
import { createPrepare } from "./admission.js";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const PATCH = "@@ -1,2 +1,3 @@\n a\n+b\n c";

const config = {
	reviewEnabled: true,
	reviewCommentPrefix: "ai-review",
	appSlug: "ai-review-bot",
	reviewer: "claude",
	agentConcurrency: 2,
	agentBudgetMs: 600_000,
	diffBudgetChars: undefined,
	tier2Enabled: false,
	feedbackEnabled: false,
} as unknown as AppConfig;

const message: ReviewRunMessage = {
	reviewer: "claude",
	owner: "o",
	repo: "r",
	pullNumber: 4,
	headSha: HEAD,
	action: "opened",
	installationId: 5,
	runId: "run1",
	sender: { login: "alice", type: "User", permission: "write" },
};

const goodPull = {
	draft: false,
	title: "t",
	body: "b",
	additions: 1,
	deletions: 0,
	changed_files: 1,
	labels: [],
	author_association: "MEMBER",
	user: { login: "alice", type: "User" },
	head: { sha: HEAD, repo: { id: 7 } },
	base: {
		sha: BASE,
		repo: { id: 7, private: false, default_branch: "main" },
	},
};

interface World {
	pull?: Record<string, unknown>;
	permission?: unknown;
	reviews?: unknown[];
	permissionError?: Error;
	overrides?: Record<string, unknown>;
	config?: Record<string, unknown>;
	files?: unknown[];
	seenPaths?: readonly string[] | undefined;
}

function prepareFor(world: World) {
	const calls: string[] = [];
	const octokit = {
		async request(route: string, params: Record<string, unknown>) {
			calls.push(route);
			if (route.endsWith("/permission")) {
				if (world.permissionError) throw world.permissionError;
				if (world.permission === undefined)
					throw Object.assign(new Error("Not Found"), { status: 404 });
				return { data: world.permission };
			}
			if (route.includes("/compare/"))
				return { data: { merge_base_commit: { sha: "c".repeat(40) } } };
			if ((params.headers as { accept?: string } | undefined)?.accept)
				return { data: "" };
			return { data: world.pull ?? goodPull };
		},
		async paginate(route: string) {
			calls.push(route);
			return route.endsWith("/files")
				? (world.files ?? [
						{ filename: "src/a.ts", status: "modified", patch: PATCH },
					])
				: (world.reviews ?? []);
		},
	};
	const prepare = createPrepare({
		octokit: octokit as never,
		config: { ...config, ...world.config },
		loadOverrides: async (changedPaths) => {
			world.seenPaths = changedPaths;
			return { overrides: world.overrides as never };
		},
		jobBudgetMs: 420_000,
		root: "/vercel/sandbox/rb",
	});
	return { prepare, calls };
}

const writer = {
	permission: "write",
	user: { login: "alice", type: "User" },
};

const ownReview = (state: string, sha: string) => ({
	id: 1,
	state,
	user: { login: "ai-review-bot[bot]" },
	body: `### ai-review\n\n<!-- ai-review:sha=${sha} -->\n<!-- ai-review:review=2 -->\n<!-- ai-review:reviewer=claude -->`,
});

describe("sandbox admission", () => {
	it("admits a trusted write sender and builds the run inputs", async () => {
		const { prepare } = prepareFor({ permission: writer });

		const result = await prepare(message);

		if (result.kind !== "ready") throw new Error(result.kind);
		expect(result.run.runInput).toMatchObject({
			runId: "run1",
			repoId: 7,
			trust: "trusted",
			headSha: HEAD,
			baseSha: BASE,
			mergeBase: "c".repeat(40),
		});
		expect(result.run.runInput.providers.length).toBeGreaterThan(0);
		expect(result.run.jobInput.pr).toMatchObject({
			headSha: HEAD,
			trusted: true,
		});
		expect(result.run.trustedDiff.files).toEqual(["src/a.ts"]);
		const stage = result.run.jobInput.stage as {
			files: Array<{ filename: string }>;
			scopedFiles: Array<{ filename: string }>;
		};
		expect(stage.files.map((f) => f.filename)).toEqual(["src/a.ts"]);
		expect(stage.scopedFiles.map((f) => f.filename)).toEqual(["src/a.ts"]);
		expect(result.run.trustedDiff.diffLines.get("src/a.ts")?.has(2)).toBe(true);
		expect(result.run.trusted.reviewCount).toBe(1);
	});

	it("supersedes when pulls.get shows another head", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			pull: { ...goodPull, head: { sha: "d".repeat(40), repo: { id: 7 } } },
		});
		await expect(prepare(message)).resolves.toEqual({ kind: "superseded" });
	});

	it.each([
		[
			"no sender on the message",
			{ ...message, sender: undefined },
			writer,
			"no_sender",
		],
		[
			"a read-only sender",
			message,
			{ ...writer, permission: "read" },
			"untrusted",
		],
		[
			"a sender with no access",
			message,
			{ ...writer, permission: "none" },
			"untrusted",
		],
		[
			"no permission answer",
			message,
			undefined,
			"sender_permission_unavailable",
		],
		[
			"a permission answer without a user",
			message,
			{ permission: "write" },
			"sender_permission_incomplete",
		],
		[
			"a bot-type sender",
			message,
			{ ...writer, user: { login: "x[bot]", type: "Bot" } },
			"untrusted",
		],
		[
			"an unknown permission level",
			message,
			{ ...writer, permission: "triage" },
			"sender_permission_incomplete",
		],
	])("goes diff-only for %s", async (_name, msg, permission, reason) => {
		const { prepare } = prepareFor({ permission });
		await expect(prepare(msg as ReviewRunMessage)).resolves.toEqual({
			kind: "diff-only",
			reason,
		});
	});

	it("admits an admin sender", async () => {
		const { prepare } = prepareFor({
			permission: { ...writer, permission: "admin" },
		});
		expect((await prepare(message)).kind).toBe("ready");
	});

	it.each([
		["a server error", Object.assign(new Error("x"), { status: 503 })],
		["a rate limit", Object.assign(new Error("x"), { status: 429 })],
		["a network failure", new Error("fetch failed")],
	])("rethrows %s on the permission lookup instead of calling the PR untrusted", async (_n, error) => {
		const { prepare } = prepareFor({ permissionError: error });
		await expect(prepare(message)).rejects.toThrow();
	});

	it("goes diff-only when the permission lookup is refused", async () => {
		const { prepare } = prepareFor({
			permissionError: Object.assign(new Error("x"), { status: 403 }),
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "sender_permission_unavailable",
		});
	});

	it.each([
		["a fork head", { head: { sha: HEAD, repo: { id: 8 } } }, "untrusted"],
		["a deleted fork", { head: { sha: HEAD, repo: null } }, "untrusted"],
		[
			"a bot author",
			{ user: { login: "dependabot[bot]", type: "Bot" } },
			"untrusted",
		],
		["a bot-type user", { user: { login: "app", type: "Bot" } }, "untrusted"],
		[
			"a missing author association",
			{ author_association: undefined },
			"untrusted",
		],
		[
			"an outside contributor",
			{ author_association: "CONTRIBUTOR" },
			"untrusted",
		],
		["a missing author", { user: null }, "incomplete_pull_request"],
		["a draft", { draft: true }, "draft"],
		[
			"no base sha",
			{ base: { repo: { id: 7, private: false, default_branch: "main" } } },
			"incomplete_pull_request",
		],
		[
			"no default branch",
			{ base: { sha: BASE, repo: { id: 7, private: false } } },
			"incomplete_pull_request",
		],
		["no title", { title: undefined }, "incomplete_pull_request"],
		["no additions", { additions: undefined }, "incomplete_pull_request"],
		["no deletions", { deletions: undefined }, "incomplete_pull_request"],
		[
			"no changed files count",
			{ changed_files: undefined },
			"incomplete_pull_request",
		],
	])("goes diff-only for %s", async (_name, patch, reason) => {
		const { prepare } = prepareFor({
			permission: writer,
			pull: { ...goodPull, ...patch },
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason,
		});
	});

	it("goes diff-only when reviews are disabled", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			config: { reviewEnabled: false },
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "review_disabled",
		});
	});

	it("goes diff-only when the repo turned the reviewer off", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			overrides: { reviewerDisabled: true },
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "reviewer_disabled",
		});
	});

	it("hands the PR's changed paths to the override loader", async () => {
		const world: World = {
			permission: writer,
			files: [
				{ filename: "src/a.ts", status: "modified", patch: PATCH },
				{ filename: "svc/b.ts", status: "modified", patch: PATCH },
			],
		};
		await prepareFor(world).prepare(message);
		expect(world.seenPaths).toEqual(["src/a.ts", "svc/b.ts"]);
	});

	it("drops files that match review.ignorePaths from the stage", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			files: [
				{ filename: "src/a.ts", status: "modified", patch: PATCH },
				{ filename: "gen/b.ts", status: "modified", patch: PATCH },
			],
			overrides: {
				reviewerDisabled: false,
				disabledSkills: new Set(),
				repoDisabledSkills: new Set(),
				extraSensitivePatterns: [],
				minSeverity: "P3",
				ignoredKeys: [],
				ignorePaths: ["gen/**"],
			},
		});
		const result = await prepare(message);
		if (result.kind !== "ready") throw new Error(result.kind);
		expect(result.run.trustedDiff.files).toEqual(["src/a.ts"]);
	});

	it("carries the disclosure lines into the trusted inputs, and none when there is nothing to say", async () => {
		const overrides = {
			reviewerDisabled: false,
			disabledSkills: new Set(),
			repoDisabledSkills: new Set(),
			extraSensitivePatterns: [],
			minSeverity: "P3",
			ignoredKeys: [],
			ignorePaths: ["gen/**"],
			ignorePathsRejected: 2,
			reviewRules: { files: [], notes: ["REVIEW.md could not be read"] },
		};
		const noisy = await prepareFor({
			permission: writer,
			files: [
				{ filename: "src/a.ts", status: "modified", patch: PATCH },
				{ filename: "gen/b.ts", status: "modified", patch: PATCH },
			],
			overrides,
		}).prepare(message);
		if (noisy.kind !== "ready") throw new Error(noisy.kind);
		expect(noisy.run.trusted.notices).toEqual([
			"Repository setting review.ignorePaths excluded 1 file from this review.",
			"2 review.ignorePaths globs were too complex and ignored.",
			"Repository rules: REVIEW.md could not be read.",
		]);
		const quiet = await prepareFor({ permission: writer }).prepare(message);
		if (quiet.kind !== "ready") throw new Error(quiet.kind);
		expect(quiet.run.trusted.notices ?? []).toEqual([]);
	});

	it("goes diff-only when every file matches review.ignorePaths", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			overrides: {
				reviewerDisabled: false,
				disabledSkills: new Set(),
				repoDisabledSkills: new Set(),
				extraSensitivePatterns: [],
				ignorePaths: ["src/**"],
			},
		});
		const result = await prepare(message);
		expect(result).toEqual({ kind: "diff-only", reason: "all_files_ignored" });
		expect("run" in result).toBe(false);
	});

	it("goes diff-only when the reviewer skips the PR's tier", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			overrides: {
				reviewerDisabled: false,
				disabledSkills: new Set(),
				repoDisabledSkills: new Set(),
				extraSensitivePatterns: [],
				runOn: [],
			},
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "tier_skipped",
		});
	});

	it.each([
		[
			"a human",
			{ id: 2, state: "CHANGES_REQUESTED", user: { login: "bob" }, body: "no" },
		],
		[
			"another bot",
			{
				id: 2,
				state: "CHANGES_REQUESTED",
				user: { login: "other[bot]" },
				body: "### other",
			},
		],
		[
			"a dismissed own review",
			{ ...ownReview("DISMISSED", "e".repeat(40)), id: 3 },
		],
	])("still admits when the blocking review is %s", async (_n, review) => {
		const { prepare } = prepareFor({ permission: writer, reviews: [review] });
		expect((await prepare(message)).kind).toBe("ready");
	});

	it("goes diff-only when the bot's own standing review requests changes", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			reviews: [ownReview("CHANGES_REQUESTED", "e".repeat(40))],
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "standing_changes_requested",
		});
	});

	it("is not blocked by an earlier request cleared by a later own approval", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			reviews: [
				ownReview("CHANGES_REQUESTED", "e".repeat(40)),
				ownReview("APPROVED", "f".repeat(40)),
			],
		});
		const result = await prepare(message);
		expect(result.kind).toBe("ready");
		if (result.kind === "ready") expect(result.run.trusted.reviewCount).toBe(3);
	});

	it("stays blocked when a later own review only comments, because a comment does not clear a request", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			reviews: [
				ownReview("CHANGES_REQUESTED", "e".repeat(40)),
				ownReview("COMMENTED", "f".repeat(40)),
			],
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "standing_changes_requested",
		});
	});

	it("admits when the only own review of another head is comment-only", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			reviews: [ownReview("COMMENTED", "f".repeat(40))],
		});
		expect((await prepare(message)).kind).toBe("ready");
	});

	it("leaves a head the bot already reviewed to the diff-only path", async () => {
		const { prepare } = prepareFor({
			permission: writer,
			reviews: [ownReview("COMMENTED", HEAD)],
		});
		await expect(prepare(message)).resolves.toEqual({
			kind: "diff-only",
			reason: "already_reviewed",
		});
	});

	it("never trusts the sender permission frozen on the queued message", async () => {
		const { prepare, calls } = prepareFor({
			permission: { ...writer, permission: "read" },
		});
		const result = await prepare({
			...message,
			sender: { login: "alice", type: "User", permission: "admin" },
		});
		expect(result.kind).toBe("diff-only");
		expect(calls).toContain(
			"GET /repos/{owner}/{repo}/collaborators/{username}/permission",
		);
	});
});
