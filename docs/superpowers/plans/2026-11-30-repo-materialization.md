# Repo Materialization (job layer + local watch) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give review agents blob reads on both sides of a PR, a diff, a worktree pool and ripgrep, backed by a persistent blobless git cache, running locally first.

**Architecture:** Plain local TypeScript under `src/materialize/`, no orchestrator code. Every git/rg call is an argv subprocess with an explicit env. Three stacked PRs: git cache + blob reader (bead 1whq), worktree pool + ripgrep (c2az), local watch backend (asi2).

**Tech Stack:** Node >=20 (`node:child_process`, `node:fs/promises`), Vitest, git >=2.49 (`cat-file --batch -Z` needs 2.43), ripgrep. No new dependencies.

**Spec:** `docs/architecture/repo-materialization-caching-and-dependencies.md` (section numbers below refer to it; its code is Python pseudo-code, ported here).

**Scaffold:** Not a new project; follows existing repo layout.

## Global Constraints

- Production and `ai-review watch` run on Node (`engines >=20`); do not use Bun APIs in `src/`.
- No inline comments, banner comments or commented-out code; named exports only; relative imports end in `.js`; docstrings only on public exports.
- Every child process: `execFile`/`spawn` with an argv array, never a shell, and an explicit `env` built by `buildEnv` (§4). Never inherit `process.env`.
- Scratch lives under `$ROOT/tmp` or `$JOBDIR`, never `/tmp`.
- Always use SHAs, never branch names (§1). Lock files are deleted on release by their owner (§3 deviation).
- Tests build a real fixture repo with `git` in a temp dir and a local `file://` origin; no network.
- `CACHE` is blobless, non-shallow: `git clone --bare --filter=blob:none --no-tags --single-branch`, config `gc.auto 0`, `maintenance.auto false`, `fetch.writeCommitGraph true`, `core.symlinks false`, `core.hooksPath /dev/null` (§6).
- Lock decision (not in spec): Node has no flock. `withLock` uses a lock file holding a `pid:token` owner, created atomically with `link()` from a temp file; a lock whose pid is dead (or whose token this process does not hold) is stale and is taken over through a `<name>.lock.takeover` guard file that also records its owner. `clearLockDir` wipes lock, temp and guard files at startup or resume. See the spec's "TypeScript port deviations" notes in sections 3 and 6 for what shipped.

## Review Focus

- Blob path `a\nb` (newline) and a path starting with `-`: reads correctly via `-Z`, no argv injection.
- Blob exactly at the size cap and one byte over: stream stays in sync for the next read.
- Two concurrent `fetchPr` calls for different PRs on one cache: serialized, both succeed.
- Lock held by a crashed process (dead pid): next caller proceeds, does not hang.
- PR whose head SHA was force-pushed away: `fetchPr` reports `stale`, not an exception.

---

## PR 1: bead ai-review-bot-1whq

### Task 1: lock.ts and env.ts

**Files:**
- Create: `src/materialize/lock.ts`, `src/materialize/env.ts`, `src/materialize/paths.ts`
- Test: `src/materialize/lock.test.ts`, `src/materialize/env.test.ts`

**Interfaces:**
- Produces:
  - `export interface Layout { root: string; cacheDir(repoId: number): string; wtDir(repoId: number, n: number): string; jobDir(runId: string): string; tmpDir: string; lockDir: string }` and `export function layoutFor(root: string): Layout` (paths.ts, §3).
  - `export async function withLock<T>(lockDir: string, name: string, fn: () => Promise<T>): Promise<T>` (waits, polls every 50 ms).
  - `export async function tryLock(lockDir: string, name: string): Promise<{ release(): Promise<void> } | null>` (non-blocking; null when held by a live pid).
  - `export function buildEnv(opts: { home: string; root: string; extra?: Record<string, string> }): Record<string, string>` (§4 base env: HOME, XDG_*, PATH from `opts.extra` or a fixed minimal path, GIT_TERMINAL_PROMPT=0, GIT_LFS_SKIP_SMUDGE=1, GIT_CONFIG_NOSYSTEM=1, GIT_CONFIG_GLOBAL, UV_* values).

- [ ] **Step 1: Write failing tests.** lock.test.ts: `serializes two withLock calls on one name`; `tryLock returns null while held and a handle after release`; `takes over a lock file whose pid is dead` (write a lock file containing a dead pid, e.g. a just-reaped child's pid); `different names do not block each other`. env.test.ts: `buildEnv never includes ANTHROPIC_API_KEY or other process.env keys` (set a sentinel in `process.env`, assert absent), `sets GIT_CONFIG_GLOBAL under XDG_CONFIG_HOME/ai-review-bot/gitconfig`.
- [ ] **Step 2: Run `pnpm vitest run src/materialize` and confirm FAIL (modules missing).**
- [ ] **Step 3: Implement.** Superseded by the shipped design (see the Global Constraints lock decision and the spec's "TypeScript port deviations"): `link()`-created `pid:token` lock file, guard-file takeover, `clearLockDir`. Original step text: lock file `$lockDir/<name>.lock` with the pid written, `process.kill(pid, 0)` for liveness, takeover via `rename`. Create `lockDir` first.
- [ ] **Step 4: Run tests, confirm PASS.**
- [ ] **Step 5: Commit** `feat(materialize): lock, env and layout helpers`.

### Task 2: git cache (bootstrap, fetch, merge-base)

**Files:**
- Create: `src/materialize/git.ts`, `src/materialize/cache.ts`, `src/materialize/test-fixture.ts` (planned as `fixture.test-helper.ts`) (test-only helper: `makeOrigin(): Promise<{ url: string; commit(files: Record<string,string|Buffer>, msg: string): Promise<string>; branch(name, from): ...; dir: string }>`; sets `uploadpack.allowFilter` and `uploadpack.allowAnySHA1InWant` true)
- Test: `src/materialize/cache.test.ts`

**Interfaces:**
- Consumes: Task 1 `Layout`, `withLock`, `buildEnv`.
- Produces:
  - `export function runGit(args: string[], opts: { cwd?: string; gitDir?: string; env: Record<string,string>; input?: Buffer }): Promise<{ stdout: Buffer }>` (rejects with the exit code and stderr; argv only).
  - `export async function ensureCache(ctx: CacheContext): Promise<void>` where `CacheContext = { layout: Layout; env: Record<string,string>; repoId: number; url: string; defaultBranch: string }`; idempotent, clones to `$ROOT/tmp/<id>.git.partial`, applies config, then `rename` to `cacheDir`.
  - `export async function fetchPr(ctx: CacheContext, pr: { number: number; headSha: string; baseSha: string }): Promise<{ status: "ok" } | { status: "stale" }>` — fetch refspecs `+<sha>:refs/rb/pr/<n>/head|base` under `withLock("<id>.git")`; on SHA-fetch failure fall back to `+refs/pull/<n>/head:refs/rb/pr/<n>/head` and verify it equals `headSha`, else `stale` (§6).
  - `export async function resolveMergeBase(ctx: CacheContext, baseSha: string, headSha: string): Promise<string | null>` (first merge-base; null when none).

- [ ] **Step 1: Failing tests** (against `makeOrigin`): `ensureCache creates a blobless bare repo with the §6 config`; `ensureCache is idempotent and leaves no .partial dir`; `a leftover .partial dir from a crashed attempt is replaced`; `fetchPr stores refs/rb/pr/N/head and base`; `second fetchPr after one new commit transfers only the delta` (assert via `git count-objects` or by pack count growing by one); `fetchPr returns stale when the head sha is gone and the pull ref differs` (origin creates `refs/pull/N/head` pointing elsewhere); `resolveMergeBase returns the fork point and null for unrelated histories`; `two concurrent fetchPr calls both succeed`.
- [ ] **Step 2: Run, confirm FAIL.**
- [ ] **Step 3: Implement** per §6 exactly (flags and config keys listed in Global Constraints).
- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: Commit** `feat(materialize): blobless git cache, per-PR fetch, merge-base`.

### Task 3: GitBlobReader

**Files:**
- Create: `src/materialize/blob-reader.ts`
- Test: `src/materialize/blob-reader.test.ts`

**Interfaces:**
- Consumes: Task 2 `CacheContext`, `ensureCache`, `fetchPr`.
- Produces:
  - `export interface BlobResult { oid: string; type: "blob" | "tree" | "commit"; size: number; content: Buffer | null; binary: boolean; lfsPointer: boolean; truncated: boolean }`
  - `export interface BlobReader { read(rev: string, path: string): Promise<BlobResult | null>; aclose(): Promise<void> }`
  - `export function createGitBlobReader(opts: { gitDir: string; env: Record<string,string>; poolSize?: number /* default 3 */; maxBytes?: number /* default 2_000_000 */ }): BlobReader`

- [ ] **Step 1: Failing tests** against the fixture cache (after `fetchPr`): reads a text blob on head and on base; `returns null for a missing path`; `returns tree result without content for a directory`; `returns commit result for a submodule gitlink`; `flags binary when a NUL appears in the first 8 KB`; `flags an LFS pointer by its version line and returns no content`; `oversize blob returns truncated and the next read is still correct` (cap 1 KB, 3 KB blob, then read another file); `blob at exactly maxBytes is not truncated`; `rejects absolute paths, '..' segments and '.git/' prefix` (throws/returns null without spawning, assert via a spy or by checking pool untouched); `path with a newline reads correctly`; `path starting with '-' reads correctly`; `respawns once after the child is killed and the read succeeds`; `fails the read when the respawned child also dies`; `10 parallel reads over a pool of 3 all return correct content`; `aclose ends all children`.
- [ ] **Step 2: Run, confirm FAIL.**
- [ ] **Step 3: Implement** §2c.2: each worker owns one `git --git-dir=<gitDir> cat-file --batch -Z` child, a per-worker mutex, request `<rev>:<path>\0`, parse header up to `\0` (`<oid> <type> <size>`, or `<rev>:<path> missing` / `ambiguous` → null), read exactly `size + 1` bytes, always drain even over cap. Idle-worker dispatch for the pool. Do not use line-based reading.
- [ ] **Step 4: Run, confirm PASS.**
- [ ] **Step 5: Commit** `feat(materialize): GitBlobReader over cat-file --batch -Z`.

### Task 4: diff

**Files:**
- Create: `src/materialize/diff.ts`
- Test: `src/materialize/diff.test.ts`

**Interfaces:**
- Consumes: Task 2 `runGit`, `CacheContext`; Task 1 `Layout`.
- Produces: `export interface DiffFile { status: string; path: string; oldPath: string | null }`; `export async function computeDiff(ctx: CacheContext, a: { mergeBase: string; headSha: string; excludePaths: string[]; jobDir: string }): Promise<{ files: DiffFile[]; patchPath: string | null }>`; writes `pr.patch` in `jobDir`; when `excludePaths.length > 1000` returns `patchPath: null`.

- [ ] **Step 1: Failing tests:** `lists added, modified, deleted files`; `a rename exposes oldPath and the patch uses the same rename detection`; `excluded paths appear in neither list nor patch` (including a path with glob characters, matched literally via `:(exclude,literal)`); `writes pr.patch under jobDir`; `more than 1000 exclusions skips the full patch`.
- [ ] **Step 2: Run, confirm FAIL.**
- [ ] **Step 3: Implement** §8: `diff --no-ext-diff --no-textconv -M -z --name-status <mb> <head> -- . <excludes>` parsed on NUL, then the same without `--name-status` redirected to `pr.patch`.
- [ ] **Step 4: Run tests, then `pnpm typecheck && pnpm lint && pnpm test`; all green.**
- [ ] **Step 5: Commit** `feat(materialize): PR diff with exclude pathspecs`. Then `/self-review`, open PR 1, `/pr-loop`, merge, close bead 1whq.

---

## PR 2: bead ai-review-bot-c2az (branch from merged PR 1)

### Task 5: worktree pool

**Files:**
- Create: `src/materialize/worktree.ts`
- Test: `src/materialize/worktree.test.ts`

**Interfaces:**
- Consumes: PR 1 (`CacheContext`, `runGit`, `withLock`, `tryLock`, `Layout`).
- Produces:
  - `export async function createWorktree(ctx: CacheContext, defaultBranchSha: string): Promise<{ n: number; path: string }>` — under `withLock("<id>.pool")`, next free index, `worktree add --no-checkout --detach`, `sparse-checkout set --no-cone '/*' '!/.serena/'`, checkout, then `touch <path>.ready` last (§7; Serena index step is a later bead).
  - `export async function leaseWorktree(ctx: CacheContext, pr: { number: number; mergeBase: string }, max: number): Promise<{ n: number; path: string; release(): Promise<void> } | null>` — policy: affinity to last PR number, then same merge-base, then least-recently-used; creates one when none free and below `max`; null otherwise; discards any worktree lacking `.ready`; exclusivity via `tryLock("<id>.wt-<n>")` held until `release`.
  - `export async function updateWorktree(wt: { n: number; path: string }, ctx: CacheContext, a: { headSha: string; mergeBase: string; prNumber: number; untrusted: boolean }): Promise<"ok" | "worktree_broken">` — `checkout --detach --force <head>`, `clean -ffdx -e node_modules -e .serena`; on failure deletes `.ready` and returns `worktree_broken`; records `meta/<id>/wt-<n>.json` (last PR, last merge-base); untrusted strips `pyrightconfig.json` files and `[tool.pyright]`/`[tool.basedpyright]` tables from `pyproject.toml` (use `smol-toml` only if already a dependency, otherwise a line-based table removal with a test).

- [ ] **Step 1: Failing tests:** `reuses a worktree across PRs`; `prefers the worktree that last served the PR number`; `rebuilds a worktree that lacks .ready`; `two leases cannot hold one worktree` (second lease gets a different one or null at max 1); `clean keeps node_modules and .serena but removes other untracked files`; `a hostile .gitignore listing a tracked file does not remove it from the checkout`; `symlink in repo checks out as a text file`; `untrusted update strips pyrightconfig.json and [tool.pyright]`; `checkout failure marks worktree_broken and removes .ready`.
- [ ] **Step 2: Run, confirm FAIL.** **Step 3: Implement** per §7. **Step 4: Run, confirm PASS.**
- [ ] **Step 5: Commit** `feat(materialize): worktree pool, leases and per-PR update`.

### Task 6: ripgrep and base-side worktree

**Files:**
- Create: `src/materialize/ripgrep.ts`
- Test: `src/materialize/ripgrep.test.ts`

**Interfaces:**
- Consumes: Task 5 worktree path; PR 1 `runGit`.
- Produces: `export async function searchText(cwd: string, pattern: string, opts: { env: Record<string,string>; maxMatches?: number; maxBytes?: number }): Promise<{ matches: { path: string; line: number; text: string }[]; truncated: boolean }>` using `rg --no-ignore --hidden --no-follow --glob '!.git' --glob '!**/node_modules/**' --glob '!.serena/**' --json -- <pattern>`; `export async function withBaseWorktree<T>(ctx: CacheContext, a: { mergeBase: string; jobDir: string }, fn: (path: string) => Promise<T>): Promise<T>` (adds `$JOBDIR/base`, removes with `worktree remove --force` in `finally`).

- [ ] **Step 1: Failing tests:** `finds a tracked file hidden by .gitignore, .ignore and .rgignore`; `does not follow symlinks`; `skips node_modules and .serena`; `caps matches and sets truncated`; `pattern starting with '-' is treated as a pattern`; `withBaseWorktree removes the worktree even when fn throws`.
- [ ] **Step 2–4:** fail, implement per §8, pass. Then `pnpm typecheck && pnpm lint && pnpm test`.
- [ ] **Step 5: Commit** `feat(materialize): ripgrep search and base-side worktree`. Then `/self-review`, open PR 2, `/pr-loop`, merge, close bead c2az.

---

## PR 3: bead ai-review-bot-asi2 (branch from merged PR 2)

### Task 7: local watch pool owner

**Files:**
- Create: `src/materialize/local-backend.ts`
- Modify: `src/cli.ts` only if the existing `watch` command needs to call `startLocalBackend` (read the command first and wire minimally; skip if the wiring would exceed ~20 lines and note it on the bead).
- Test: `src/materialize/local-backend.test.ts`

**Interfaces:**
- Consumes: PR 1 and PR 2 exports.
- Produces: `export async function startLocalBackend(opts: { root: string; home: string }): Promise<{ layout: Layout; env: Record<string,string>; stop(): Promise<void> }>` — takes `tryLock("watch")` (second instance throws `already running`), runs resume cleanup (delete stale `*.lock` under each cache and `worktrees/*/`, `git worktree prune`, empty `jobs/` and `tmp/`), writes the bot gitconfig at `$XDG_CONFIG_HOME/ai-review-bot/gitconfig`, `touch $ROOT/.metadata_never_index`; `export function localReviewMode(trust: "trusted" | "untrusted", vercelConfigured: boolean): "worktree" | "vercel" | "blob-only"` (§2b: untrusted → vercel when configured, else blob-only, logged).

- [ ] **Step 1: Failing tests:** `second start while the first is running throws`; `start after a crash cleans stale git locks, prunes worktrees and empties jobs and tmp`; `bot gitconfig exists and the user's ~/.gitconfig is not read` (a fixture HOME gitconfig with an alias must not apply); `localReviewMode` table for all four inputs.
- [ ] **Step 2–4:** fail, implement, pass; full gate green.
- [ ] **Step 5: Commit** `feat(materialize): local watch backend`. Then `/self-review`, open PR 3, `/pr-loop`, merge, close bead asi2.
- [ ] **Step 6: End-to-end check on one real PR** (the bead's acceptance): run the local backend against a real repo PR twice, confirm the second fetch is a small delta and an untrusted PR gets blob reads only. Record the result on the bead.

## Self-review notes

- Spec coverage: §3 layout (Task 1), §4 env (Task 1), §6 (Task 2), §2c.2 + §8 read_file (Task 3), §8 diff (Task 4), §7 (Task 5), §8 ripgrep/base worktree (Task 6), §2b (Task 7). Deferred by design: §2a/2c.1/5/13 orchestrator, §9 credentials and network policy, §10 deps, §11 Serena, §14 housekeeping, prefetch via `fetch --stdin` (add to a follow-up if reviewer tools need it).
- Credential helper socket from §2b is deferred: nothing in this slice fetches from a private remote; tracked on bead asi2 when a real private-repo run needs it.
