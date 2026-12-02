import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PolledPullRequest } from "../watch.js";
import { buildEnv } from "./env.js";
import { layoutFor } from "./paths.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { watchToolOpener } from "./watch-tools.js";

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
		env: buildEnv({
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

	it("opens nothing when the polled PR carries no base repo", async () => {
		const open = watchToolOpener(backend, 1);
		expect(await open(polled({ base: undefined }), [])).toBeNull();
	});
});
