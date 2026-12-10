import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { OctokitLike } from "../reviewer-tools/github-port.js";
import type { PolledPullRequest } from "../watch.js";
import { buildEnv } from "./env.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { watchToolOpener } from "./watch-tools.js";
import { leaseWorktree } from "./worktree.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let origin: Origin;
let home: string;
let backend: Parameters<typeof watchToolOpener>[0];
let baseSha: string;
let headSha: string;

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "watch-tools-root-"));
	const layout = layoutFor(join(home, "root"));
	backend = {
		layout,
		gitEnv: buildEnv({
			home,
			root: layout.root,
			extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		}),
	};
	baseSha = await origin.commit({ "a.txt": "base\n" }, "base");
	await origin.branch("pr-1", baseSha);
	headSha = await origin.commit({ "a.txt": "head\n" }, "pr");
	await origin.branch("main", baseSha);
});

afterEach(async () => {
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

const polled = (
	overrides: Partial<PolledPullRequest> = {},
): PolledPullRequest => ({
	merged: false,
	state: "open",
	draft: false,
	head: { sha: headSha },
	additions: 1,
	deletions: 0,
	changed_files: 1,
	title: "t",
	body: null,
	author_association: "OWNER",
	base: {
		sha: baseSha,
		repo: {
			id: 5,
			default_branch: "main",
			clone_url: origin.url,
			private: false,
		},
	},
	...overrides,
});

describe("watchToolOpener", () => {
	it("opens tools for a trusted author on a public repo", async () => {
		const session = await watchToolOpener(backend, 1)(polled(), []);
		expect(session).not.toBeNull();
		await session?.dispose();
	});

	it("attaches the GitHub port and the pull request text when given an octokit", async () => {
		const octokit = {} as OctokitLike;
		const open = watchToolOpener(backend, 1, {
			github: { octokit, owner: "o", repo: "r" },
		});
		const session = await open(
			polled({
				title: "feat: x",
				body: "Fixes #3",
				head: { sha: headSha, ref: "feat/x" },
			}),
			[],
		);
		expect(session?.env.github).toBeDefined();
		expect(session?.env.pr).toEqual({
			title: "feat: x",
			body: "Fixes #3",
			branch: "feat/x",
			headSha,
		});
		await session?.dispose();
	});

	it("leaves the GitHub port off when no octokit is given", async () => {
		const session = await watchToolOpener(backend, 1)(polled(), []);
		expect(session?.env.github).toBeUndefined();
		expect(session?.env.pr).toBeUndefined();
		await session?.dispose();
	});

	it("opens nothing for an author outside the repo", async () => {
		const open = watchToolOpener(backend, 1);
		expect(await open(polled({ author_association: "NONE" }), [])).toBeNull();
	});

	it("opens nothing for a private repo", async () => {
		const open = watchToolOpener(backend, 1);
		const base = polled().base;
		const privateRepo = polled({
			base: base && {
				...base,
				repo: base.repo && { ...base.repo, private: true },
			},
		});
		expect(await open(privateRepo, [])).toBeNull();
	});

	it("opens tools for a private repository when git credentials are available", async () => {
		const open = watchToolOpener(backend, 1, { credentials: true });
		const base = polled().base;
		const privateRepo = polled({
			base: base && {
				...base,
				repo: base.repo && { ...base.repo, private: true },
			},
		});
		const session = await open(privateRepo, []);
		expect(session).not.toBeNull();
		await session?.dispose();
	});

	it("opens nothing when the polled PR carries no base repo", async () => {
		const open = watchToolOpener(backend, 1);
		expect(await open(polled({ base: undefined }), [])).toBeNull();
	});

	it("disposes its own session and returns null when the caller stopped waiting", async () => {
		const open = watchToolOpener(backend, 1);
		const abandoned = new AbortController();
		const opening = open(polled(), [], abandoned.signal);
		abandoned.abort();
		expect(await opening).toBeNull();
		const lease = await leaseWorktree(
			{
				layout: backend.layout,
				env: backend.gitEnv,
				repoId: 5,
				url: origin.url,
				defaultBranch: "main",
			},
			{ number: 2, mergeBase: baseSha },
			1,
		);
		expect(lease).not.toBeNull();
		await lease?.release();
	});

	it("drain waits for an opening that is still running", async () => {
		const open = watchToolOpener(backend, 1);
		let settled = false;
		const opening = open(polled(), []).then((session) => {
			settled = true;
			return session;
		});
		await open.drain();
		expect(settled).toBe(true);
		await (await opening)?.dispose();
	});

	it("drain gives up after its timeout instead of stalling exit", async () => {
		const open = watchToolOpener(backend, 1);
		const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
		const opening = open(polled(), []);
		await open.drain(0);
		expect(warn).toHaveBeenCalledWith(
			"reviewer tool openings still running at exit",
			expect.objectContaining({ timeoutMs: 0 }),
		);
		await (await opening)?.dispose();
		warn.mockRestore();
	});
});
