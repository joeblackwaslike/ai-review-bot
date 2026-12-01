import {
	lstat,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CacheContext, ensureCache, fetchPr } from "./cache.js";
import { buildEnv } from "./env.js";
import { GitError, runGit } from "./git.js";
import { layoutFor } from "./paths.js";
import { searchText } from "./ripgrep.js";
import { makeOrigin, type Origin } from "./test-fixture.js";
import { createWorktree, leaseWorktree, updateWorktree } from "./worktree.js";

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

let origin: Origin;
let home: string;
let ctx: CacheContext;
let mainSha: string;

beforeEach(async () => {
	origin = await makeOrigin();
	home = await mkdtemp(join(tmpdir(), "materialize-root-"));
	const layout = layoutFor(join(home, "root"));
	ctx = {
		layout,
		env: buildEnv({
			home,
			root: layout.root,
			extra: { PATH: process.env.PATH ?? "/usr/bin:/bin" },
		}),
		repoId: 7,
		url: origin.url,
		defaultBranch: "main",
	};
	mainSha = await origin.commit({ "a.txt": "a\n" }, "base");
	await ensureCache(ctx);
});

afterEach(async () => {
	await origin.cleanup();
	await rm(home, { recursive: true, force: true });
});

const exists = (path: string) =>
	stat(path).then(
		() => true,
		() => false,
	);

async function prCommit(
	number: number,
	files: Record<string, string | Buffer>,
): Promise<string> {
	await origin.branch(`pr-${number}`, mainSha);
	const headSha = await origin.commit(files, `pr ${number}`);
	await fetchPr(ctx, { number, headSha, baseSha: mainSha });
	return headSha;
}

async function forceCommit(
	number: number,
	files: Record<string, string>,
): Promise<string> {
	await origin.branch(`pr-${number}`, mainSha);
	const git = { cwd: origin.dir, env: origin.env };
	for (const [name, content] of Object.entries(files)) {
		await writeFile(join(origin.dir, name), content);
	}
	await runGit(["add", "-f", ...Object.keys(files)], git);
	await runGit(["commit", "-q", "-m", `pr ${number}`], git);
	const head = (await runGit(["rev-parse", "HEAD"], git)).stdout
		.toString("utf8")
		.trim();
	await fetchPr(ctx, { number, headSha: head, baseSha: mainSha });
	return head;
}

const update = async (
	wt: { n: number; path: string },
	headSha: string,
	prNumber: number,
	untrusted = false,
) =>
	(
		await updateWorktree(wt, ctx, {
			headSha,
			mergeBase: mainSha,
			prNumber,
			untrusted,
		})
	).status;

describe("createWorktree", () => {
	it("checks out the default branch and writes .ready last", async () => {
		const wt = await createWorktree(ctx, mainSha);
		expect(wt.n).toBe(1);
		expect(await readFile(join(wt.path, "a.txt"), "utf8")).toBe("a\n");
		expect(await exists(ctx.layout.wtReady(ctx.repoId, wt.n))).toBe(true);
		const second = await createWorktree(ctx, mainSha);
		expect(second.n).toBe(2);
	});

	it("a failed create leaves no worktree dir and no .ready", async () => {
		await expect(createWorktree(ctx, "0".repeat(40))).rejects.toBeInstanceOf(
			GitError,
		);
		expect(await exists(ctx.layout.wtDir(ctx.repoId, 1))).toBe(false);
		expect(await exists(ctx.layout.wtReady(ctx.repoId, 1))).toBe(false);
	});

	it("parallel creates get unique indexes", async () => {
		const made = await Promise.all([
			createWorktree(ctx, mainSha),
			createWorktree(ctx, mainSha),
			createWorktree(ctx, mainSha),
		]);
		expect(new Set(made.map((w) => w.n)).size).toBe(3);
	});

	it("never writes a repo .serena directory to disk", async () => {
		const sha = await origin.commit({ ".serena/project.yml": "x\n" }, "serena");
		await ensureCache(ctx);
		await fetchPr(ctx, { number: 1, headSha: sha, baseSha: mainSha });
		const wt = await createWorktree(ctx, sha);
		expect(await exists(join(wt.path, ".serena"))).toBe(false);
	});
});

describe("leaseWorktree", () => {
	const pr = (number: number) => ({ number, mergeBase: mainSha });

	it("reuses a worktree across PRs", async () => {
		const first = await leaseWorktree(ctx, pr(1), 3);
		expect(first).not.toBeNull();
		await first?.release();
		const second = await leaseWorktree(ctx, pr(2), 3);
		expect(second?.n).toBe(first?.n);
		await second?.release();
	});

	it("prefers the worktree that last served the PR number", async () => {
		const a = await leaseWorktree(ctx, pr(1), 3);
		const b = await leaseWorktree(ctx, pr(2), 3);
		if (!a || !b) throw new Error("expected two leases");
		expect(a.n).not.toBe(b.n);
		await update(a, mainSha, 1);
		await update(b, mainSha, 2);
		await a.release();
		await b.release();
		const again = await leaseWorktree(ctx, pr(1), 3);
		expect(again?.n).toBe(a.n);
		await again?.release();
		const other = await leaseWorktree(ctx, pr(2), 3);
		expect(other?.n).toBe(b.n);
		await other?.release();
	});

	it("falls back to the worktree sharing the merge-base", async () => {
		const a = await leaseWorktree(ctx, pr(1), 3);
		const b = await leaseWorktree(ctx, pr(2), 3);
		if (!a || !b) throw new Error("expected two leases");
		const otherBase = await origin.commit({ "b.txt": "b\n" }, "next");
		await updateWorktree(a, ctx, {
			headSha: mainSha,
			mergeBase: otherBase,
			prNumber: 1,
			untrusted: false,
		});
		await update(b, mainSha, 2);
		await a.release();
		await b.release();
		const lease = await leaseWorktree(ctx, pr(99), 3);
		expect(lease?.n).toBe(b.n);
		await lease?.release();
	});

	it("rebuilds a worktree that lacks .ready", async () => {
		const first = await leaseWorktree(ctx, pr(1), 1);
		if (!first) throw new Error("expected a lease");
		await first.release();
		await rm(ctx.layout.wtReady(ctx.repoId, first.n));
		await writeFile(join(first.path, "stale.txt"), "stale");
		const next = await leaseWorktree(ctx, pr(1), 1);
		expect(next).not.toBeNull();
		expect(await exists(join(next?.path ?? "", "stale.txt"))).toBe(false);
		expect(await exists(ctx.layout.wtReady(ctx.repoId, next?.n ?? 0))).toBe(
			true,
		);
		await next?.release();
	});

	it("two leases cannot hold one worktree", async () => {
		const first = await leaseWorktree(ctx, pr(1), 1);
		expect(first).not.toBeNull();
		expect(await leaseWorktree(ctx, pr(2), 1)).toBeNull();
		await first?.release();
		const third = await leaseWorktree(ctx, pr(2), 1);
		expect(third?.n).toBe(first?.n);
		await third?.release();
	});

	it("hands different worktrees to concurrent leases below max", async () => {
		const [a, b] = await Promise.all([
			leaseWorktree(ctx, pr(1), 2),
			leaseWorktree(ctx, pr(2), 2),
		]);
		expect(a).not.toBeNull();
		expect(b).not.toBeNull();
		expect(a?.n).not.toBe(b?.n);
		await a?.release();
		await b?.release();
	});

	async function seedMeta(n: number, lastUsedAt: number): Promise<void> {
		const path = ctx.layout.wtMeta(ctx.repoId, n);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(
			path,
			JSON.stringify({ lastPr: 500 + n, lastMergeBase: mainSha, lastUsedAt }),
		);
	}

	it("picks the least recently used worktree when nothing else matches", async () => {
		const leases = await Promise.all([
			leaseWorktree(ctx, pr(1), 3),
			leaseWorktree(ctx, pr(2), 3),
			leaseWorktree(ctx, pr(3), 3),
		]);
		for (const l of leases) await l?.release();
		await seedMeta(1, 300);
		await seedMeta(2, 100);
		await seedMeta(3, 200);
		const lease = await leaseWorktree(ctx, pr(99), 3);
		expect(lease?.n).toBe(2);
		await lease?.release();
	});

	it.each([
		"{",
		'{"lastPr":"x","lastUsedAt":null,"lastMergeBase":7}',
		"[]",
		"null",
	])("treats corrupt meta %j as no history", async (raw) => {
		const first = await leaseWorktree(ctx, pr(1), 1);
		await first?.release();
		const path = ctx.layout.wtMeta(ctx.repoId, first?.n ?? 0);
		await mkdir(dirname(path), { recursive: true });
		await writeFile(path, raw);
		const again = await leaseWorktree(ctx, pr(1), 1);
		expect(again?.n).toBe(first?.n);
		await again?.release();
	});

	it("parallel leases on max=1 yield exactly one winner", async () => {
		const results = await Promise.all(
			[1, 2, 3, 4].map((n) => leaseWorktree(ctx, pr(n), 1)),
		);
		expect(results.filter((r) => r !== null)).toHaveLength(1);
		for (const r of results) await r?.release();
	});

	it("a held unready worktree counts toward max and is not discarded", async () => {
		const held = await leaseWorktree(ctx, pr(1), 1);
		if (!held) throw new Error("expected a lease");
		await rm(ctx.layout.wtReady(ctx.repoId, held.n));
		expect(await leaseWorktree(ctx, pr(2), 1)).toBeNull();
		expect(await exists(held.path)).toBe(true);
		await held.release();
	});

	it("release twice is harmless", async () => {
		const lease = await leaseWorktree(ctx, pr(1), 1);
		await lease?.release();
		await lease?.release();
		const next = await leaseWorktree(ctx, pr(2), 1);
		expect(next).not.toBeNull();
		await next?.release();
	});

	it.each([0, -1, 1.5])("rejects max %j", async (max) => {
		await expect(leaseWorktree(ctx, pr(1), max)).rejects.toThrow(/invalid max/);
	});
});

describe("updateWorktree", () => {
	async function leased() {
		const lease = await leaseWorktree(
			ctx,
			{ number: 1, mergeBase: mainSha },
			2,
		);
		if (!lease) throw new Error("expected a lease");
		return lease;
	}

	it("checks out the head and records lease meta", async () => {
		const head = await prCommit(1, { "a.txt": "changed\n" });
		const wt = await leased();
		expect(await update(wt, head, 1)).toBe("ok");
		expect(await readFile(join(wt.path, "a.txt"), "utf8")).toBe("changed\n");
		const meta = JSON.parse(
			await readFile(ctx.layout.wtMeta(ctx.repoId, wt.n), "utf8"),
		);
		expect(meta).toMatchObject({ lastPr: 1, lastMergeBase: mainSha });
		expect(typeof meta.lastUsedAt).toBe("number");
		await wt.release();
	});

	it("clean keeps node_modules and .serena but removes other untracked files", async () => {
		const wt = await leased();
		await mkdir(join(wt.path, "pkg/node_modules/x"), { recursive: true });
		await writeFile(join(wt.path, "pkg/node_modules/x/i.js"), "1");
		await mkdir(join(wt.path, ".serena"), { recursive: true });
		await writeFile(join(wt.path, ".serena/cache"), "1");
		await writeFile(join(wt.path, "junk.txt"), "1");
		await mkdir(join(wt.path, "build"), { recursive: true });
		await writeFile(join(wt.path, "build/out.js"), "1");
		expect(await update(wt, mainSha, 1)).toBe("ok");
		expect(await exists(join(wt.path, "pkg/node_modules/x/i.js"))).toBe(true);
		expect(await exists(join(wt.path, ".serena/cache"))).toBe(true);
		expect(await exists(join(wt.path, "junk.txt"))).toBe(false);
		expect(await exists(join(wt.path, "build"))).toBe(false);
		await wt.release();
	});

	it("a hostile .gitignore listing a tracked file does not remove it from the checkout", async () => {
		const first = await forceCommit(1, {
			".gitignore": "secret.txt\n",
			"secret.txt": "kept\n",
		});
		const wt = await leased();
		expect(await update(wt, first, 1)).toBe("ok");
		expect(await readFile(join(wt.path, "secret.txt"), "utf8")).toBe("kept\n");
		const second = await forceCommit(2, {
			".gitignore": "secret.txt\n",
			"secret.txt": "changed needle\n",
		});
		expect(await update(wt, second, 2)).toBe("ok");
		expect(await readFile(join(wt.path, "secret.txt"), "utf8")).toBe(
			"changed needle\n",
		);
		const found = await searchText(wt.path, "needle", { env: ctx.env });
		expect(found.matches.map((m) => m.path)).toEqual(["secret.txt"]);
		await wt.release();
	});

	it("clean -ffdx removes ignored files but keeps node_modules and .serena", async () => {
		const head = await forceCommit(1, { ".gitignore": "ignored.txt\n" });
		const wt = await leased();
		expect(await update(wt, head, 1)).toBe("ok");
		await writeFile(join(wt.path, "ignored.txt"), "x");
		await mkdir(join(wt.path, "pkg/node_modules/m"), { recursive: true });
		await writeFile(join(wt.path, "pkg/node_modules/m/i.js"), "1");
		await mkdir(join(wt.path, ".serena"), { recursive: true });
		await writeFile(join(wt.path, ".serena/c"), "1");
		expect(await update(wt, head, 1)).toBe("ok");
		expect(await exists(join(wt.path, "ignored.txt"))).toBe(false);
		expect(await exists(join(wt.path, "pkg/node_modules/m/i.js"))).toBe(true);
		expect(await exists(join(wt.path, ".serena/c"))).toBe(true);
		await wt.release();
	});

	it("symlink in repo checks out as a text file", async () => {
		const head = await prCommit(1, { "a.txt": "a\n" });
		await origin.branch("sym", head);
		const blob = (
			await runGit(["hash-object", "-w", "--stdin"], {
				cwd: origin.dir,
				env: origin.env,
				input: Buffer.from("/etc/passwd"),
			})
		).stdout
			.toString("utf8")
			.trim();
		await runGit(
			["update-index", "--add", "--cacheinfo", `120000,${blob},link`],
			{ cwd: origin.dir, env: origin.env },
		);
		await runGit(["commit", "-q", "-m", "symlink"], {
			cwd: origin.dir,
			env: origin.env,
		});
		const symHead = (
			await runGit(["rev-parse", "HEAD"], {
				cwd: origin.dir,
				env: origin.env,
			})
		).stdout
			.toString("utf8")
			.trim();
		await fetchPr(ctx, { number: 2, headSha: symHead, baseSha: mainSha });
		const wt = await leased();
		expect(await update(wt, symHead, 2)).toBe("ok");
		expect((await lstat(join(wt.path, "link"))).isSymbolicLink()).toBe(false);
		expect(await readFile(join(wt.path, "link"), "utf8")).toBe("/etc/passwd");
		await wt.release();
	});

	describe("untrusted sanitize", () => {
		const bypasses: Record<string, string> = {
			"inline.toml": 'tool = { pyright = { venvPath = "x" } }\n',
			"quoted.toml": '[tool."pyright"]\nvenvPath = "x"\n',
			"escaped.toml": '[tool."pyr\\u0069ght"]\nvenvPath = "x"\n',
			"multiline.toml":
				"[tool.x]\ns = '''\n[tool.other]\n'''\n[tool.pyright]\nvenvPath = \"x\"\n",
			"basedpyright.toml": "[tool.basedpyright]\nx = 1\n",
		};

		it.each(
			Object.keys(bypasses),
		)("deletes pyproject with %s", async (name) => {
			const head = await prCommit(1, {
				"keep.txt": "k\n",
				[`${name}/pyproject.toml`]: bypasses[name] ?? "",
			});
			const wt = await leased();
			expect(await update(wt, head, 1, true)).toBe("ok");
			expect(await exists(join(wt.path, name, "pyproject.toml"))).toBe(false);
			expect(await exists(join(wt.path, "keep.txt"))).toBe(true);
			await wt.release();
		});

		it("deletes pyrightconfig.json in any case and depth, keeps pyright-free pyproject", async () => {
			const head = await prCommit(1, {
				"pyrightconfig.json": "{}",
				"PyrightConfig.JSON": "{}",
				"a/b/c/pyrightconfig.json": "{}",
				"pyproject.toml":
					'[project]\nname = "x"\n[tool.ruff]\nline-length = 88\n',
				"Sub/PyProject.TOML": "[tool.pyright]\nx = 1\n",
			});
			const wt = await leased();
			expect(await update(wt, head, 1, true)).toBe("ok");
			expect(await exists(join(wt.path, "pyrightconfig.json"))).toBe(false);
			expect(await exists(join(wt.path, "PyrightConfig.JSON"))).toBe(false);
			expect(await exists(join(wt.path, "a/b/c/pyrightconfig.json"))).toBe(
				false,
			);
			expect(await exists(join(wt.path, "Sub/PyProject.TOML"))).toBe(false);
			expect(await readFile(join(wt.path, "pyproject.toml"), "utf8")).toContain(
				"[tool.ruff]",
			);
			await wt.release();
		});

		it("walks nested .serena dirs but skips the root one", async () => {
			const wt = await leased();
			await mkdir(join(wt.path, "pkg/.serena"), { recursive: true });
			await writeFile(join(wt.path, "pkg/.serena/pyrightconfig.json"), "{}");
			await mkdir(join(wt.path, ".serena"), { recursive: true });
			await writeFile(join(wt.path, ".serena/pyrightconfig.json"), "{}");
			expect(await update(wt, mainSha, 1, true)).toBe("ok");
			expect(
				await exists(join(wt.path, "pkg/.serena/pyrightconfig.json")),
			).toBe(false);
			expect(await exists(join(wt.path, ".serena/pyrightconfig.json"))).toBe(
				true,
			);
			await wt.release();
		});

		it("deletes an oversized pyproject.toml", async () => {
			const head = await prCommit(1, {
				"big/pyproject.toml": `# ${"x".repeat(1024 * 1024 + 1)}\n`,
			});
			const wt = await leased();
			expect(await update(wt, head, 1, true)).toBe("ok");
			expect(await exists(join(wt.path, "big/pyproject.toml"))).toBe(false);
			await wt.release();
		});

		it("removes symlinked configs without reading through them", async () => {
			const outside = join(home, "outside.toml");
			await writeFile(outside, '[project]\nname = "safe"\n');
			const wt = await leased();
			const pkg = join(wt.path, "node_modules/pkg");
			await mkdir(pkg, { recursive: true });
			await symlink(outside, join(pkg, "pyproject.toml"));
			await symlink(outside, join(pkg, "PyrightConfig.JSON"));
			expect(await update(wt, mainSha, 1, true)).toBe("ok");
			expect(await exists(join(pkg, "pyproject.toml"))).toBe(false);
			expect(await exists(join(pkg, "PyrightConfig.JSON"))).toBe(false);
			expect(await readFile(outside, "utf8")).toBe(
				'[project]\nname = "safe"\n',
			);
			await wt.release();
		});

		it("does not touch tracked configs on a trusted update after an untrusted one", async () => {
			const head = await prCommit(1, {
				"pyrightconfig.json": "{}",
				"pyproject.toml": "[tool.pyright]\nx = 1\n",
			});
			const wt = await leased();
			expect(await update(wt, head, 1, true)).toBe("ok");
			expect(await exists(join(wt.path, "pyrightconfig.json"))).toBe(false);
			expect(await update(wt, head, 1, false)).toBe("ok");
			expect(await readFile(join(wt.path, "pyrightconfig.json"), "utf8")).toBe(
				"{}",
			);
			expect(await readFile(join(wt.path, "pyproject.toml"), "utf8")).toContain(
				"[tool.pyright]",
			);
			await wt.release();
		});
	});

	it("trusted update leaves pyright config alone", async () => {
		const head = await prCommit(1, { "pyrightconfig.json": "{}" });
		const wt = await leased();
		expect(await update(wt, head, 1, false)).toBe("ok");
		expect(await exists(join(wt.path, "pyrightconfig.json"))).toBe(true);
		await wt.release();
	});

	it("checkout failure returns the GitError, removes .ready and the lease rebuilds a clean worktree", async () => {
		const wt = await leased();
		await writeFile(join(wt.path, "stale.txt"), "stale");
		const result = await updateWorktree(wt, ctx, {
			headSha: "0".repeat(40),
			mergeBase: mainSha,
			prNumber: 1,
			untrusted: false,
		});
		expect(result.status).toBe("worktree_broken");
		expect(result.status === "worktree_broken" && result.error).toBeInstanceOf(
			GitError,
		);
		expect(await exists(ctx.layout.wtReady(ctx.repoId, wt.n))).toBe(false);
		await wt.release();
		const again = await leased();
		expect(await exists(join(again.path, "stale.txt"))).toBe(false);
		expect(await exists(ctx.layout.wtReady(ctx.repoId, again.n))).toBe(true);
		await again.release();
	});

	it("rejects a worktree path that is not the layout path", async () => {
		await expect(
			updateWorktree({ n: 1, path: "/tmp/elsewhere" }, ctx, {
				headSha: mainSha,
				mergeBase: mainSha,
				prNumber: 1,
				untrusted: false,
			}),
		).rejects.toThrow(/does not match/);
	});
});
