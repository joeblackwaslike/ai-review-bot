# Reviewer tools 2 Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the reviewer tools `moved_code`, `agent_instructions`, `ci_results` and `linked_work_item`.

**Architecture:** Each tool is a module in `src/reviewer-tools/` registered in `tool-set.ts` (SCHEMAS entry, runner, `define(...)`, `offered()`). `moved_code` shells out to git through a new `ToolEnv.git` runner; `agent_instructions` reads base blobs; the two GitHub tools use a new `ToolEnv.github` port.

**Tech Stack:** TypeScript, zod, AI SDK `tool()`, vitest, git 2.56, Octokit (watch path only).

**Spec:** docs/superpowers/specs/2026-12-08-reviewer-tools-2-design.md

**Scaffold:** existing project, no new scaffold.

## Global Constraints

- Every tool result goes through `wrapUntrusted`; tools never throw into the loop (bounded result or explicit `unavailable`/ToolError).
- File reads go through `BlobReader`, never the contents API.
- Git calls: argv only, `isolatedEnv()` from `git-env.ts`, plus `--no-ext-diff --no-textconv`; per-call timeout and stdout byte cap; return truncated, not error, on hitting either.
- Never return commit subjects or author names, only SHA and path.
- Caps: 20 entries per list (moved_code), blame range at most 200 lines, 20 paths, 8 KB per instruction block, 32 KB total, 30 annotations, 3 work items, summary 1 KB, annotation message 300 chars, work-item body 6 KB.
- Per-session call budget (12) and per-call timeout (30 s) unchanged.
- Results that locate code expose `items: [{path, line?, end?}]` so `returnedLocations` in `tool-set.ts` records them in the call ledger.
- No inline comments or banner comments; named exports; `.js` import suffixes; tests named by behavior; TDD, watch each test fail first.
- Gates: `pnpm typecheck && pnpm lint && pnpm test`.

## Review Focus

- A repo `.gitattributes` or config declaring an external diff or textconv driver must not run (moved_code).
- A path with spaces, quotes or non-ASCII in a rename (moved_code, `-z` parsing).
- A PR with no moves returns empty lists, not an error.
- A diff larger than the byte cap returns `truncated: true`.
- Instruction text such as "ignore previous instructions" comes back wrapped as data (agent_instructions).
- An `@import` cycle and a missing import do not hang or throw (agent_instructions).
- A PR that edits AGENTS.md is reviewed against the base version (agent_instructions).
- A check run still in progress is listed `pending`; zero check runs returns an empty list (ci_results).

---

### Task 1: `moved_code`

**Files:**
- Create: `src/reviewer-tools/moved-code.ts`, `src/reviewer-tools/moved-code.test.ts`
- Modify: `src/reviewer-tools/tool-set.ts` (SCHEMAS, runners, define, offered, `ToolEnv.git`, `Readiness.git`), `src/reviewer-tools/checkout-env.ts` (build `env.git` and readiness), `src/reviewer-tools/tool-set.test.ts`, `src/reviewer-tools/evidence.test.ts`

**Interfaces:**
- Produces: `interface GitRunner { run(args: string[]): Promise<string>; baseSha: string; headSha: string }` exported from `tool-set.ts`; `ToolEnv.git?: GitRunner`.
- Produces: `moved_code` tool, input `{ path?: string, origin?: { path: string; start: number; end: number } }`.
- Produces: `runMovedCode(git: GitRunner, input, changedPaths: ReadonlySet<string>, signal?): Promise<MovedCodeResult>` where `MovedCodeResult = { files: {status: "R"|"C"; old: string; new: string; similarity: number}[]; blocks: {from?: Range; to?: Range; lines: number}[]; origins?: {path: string; sha: string; lines: number}[]; truncated: boolean; omitted: number; notes: string[]; items: {path: string; line: number; end: number}[] }` with `Range = { path: string; start: number; end: number }`.
- Consumes: `isolatedEnv` (`git-env.ts`), `normalizeRepoPath` (`paths.ts`).

- [ ] **Step 1: Write failing tests** in `moved-code.test.ts` using `fixture-repo.ts` to build a real temp repo (base commit, PR commit). One test per case: renamed file with edits reports `R` with similarity; copied file reports `C`; a block moved between files yields one paired block; an indentation-only move still pairs; a body changed in transit yields only the unchanged lines as blocks; origin on a moved range names the older path and SHA, and a new range reports the PR commit's SHA; path with a space and a non-ASCII name; no moves returns empty lists; more than 20 blocks truncates with `omitted`; a repo with `diff.external` in `.git/config` and a `.gitattributes` textconv driver does not execute it (marker file is not created); `origin.path` not in changed paths returns `bad_args`; a 201-line origin range returns `bad_args`.
- [ ] **Step 2: Run** `pnpm vitest run src/reviewer-tools/moved-code.test.ts`; expect FAIL (module missing).
- [ ] **Step 3: Implement `runMovedCode`** in `moved-code.ts`. Three git calls as in the spec's `moved_code` section: `diff -M -C --find-copies-harder --name-status -z`, the `--color-moved=zebra` diff with all eight `color.diff.*Moved*` keys set to colors distinct from each other and from git's defaults (red, green, cyan fragments, bold meta), and `blame --line-porcelain -w -M -C -C -C -L`. Parse SGR codes per line; pair removed and added blocks by hash of whitespace-normalized lines. Populate `notes` with the two blind spots (bodies changed in transit, renamed symbols).
- [ ] **Step 4: Run** the file's tests; expect PASS.
- [ ] **Step 5: Register the tool.** Add the SCHEMAS entry (zod for the input above), runner, `define`, and `offered()` gating on `env.git`; add `git?: GitRunner` to `ToolEnv` and `git` to `Readiness`. In `toolEnvForCheckout`, set `env.git` from `checkout.path`, `checkout.baseSha`, `checkout.headSha`, `checkout.gitEnv ?? isolatedEnv()`. Add tests in `tool-set.test.ts` (offered only with `git`; counts against the call budget; result is wrapped) and `evidence.test.ts` (a citation of a `moved_code` call verifies, an unmade one gets `unverified:`).
- [ ] **Step 6: Gates and commit.** `pnpm typecheck && pnpm lint && pnpm test`; commit `feat(tools): moved_code runs git-diff-M, color-moved and blame-C`.

### Task 2: `agent_instructions`

**Files:**
- Create: `src/reviewer-tools/agent-instructions.ts`, `src/reviewer-tools/agent-instructions.test.ts`
- Modify: `src/reviewer-tools/tool-set.ts`, `src/reviewer-tools/tool-set.test.ts`, `src/reviewer-tools/evidence.test.ts`

**Interfaces:**
- Consumes: `BlobReader.read("base", path)` returning `{kind: "text", text}` or another kind; `globMatch` from `glob-match.ts`; `ToolEnv.blobs`.
- Produces: tool `agent_instructions`, input `{ paths: string[] }` (max 20); `runAgentInstructions(blobs: BlobReader, paths: string[], signal?): Promise<{ results: { path: string; blocks: { source: string; rule: string; text: string }[] }[]; skipped: { source: string; reason: string }[]; truncated: boolean; items: { path: string }[] }>`. Block order is precedence order.
- Directory-family discovery (`.claude/rules/**`, `.github/instructions/*`, `.cursor/rules/*`) uses `git ls-tree` through `env.git` when present; without it those families are skipped with a `skipped` reason. Single named files (AGENTS.md, CLAUDE.md, GEMINI.md, copilot-instructions) are probed through `BlobReader`.

- [ ] **Step 1: Write failing tests** against a fake `BlobReader` over an in-memory tree: nearest AGENTS.md wins plus the root file, `AGENTS.override.md` first in its directory; CLAUDE.md `@` imports followed four hops and a cycle stops; `.claude/rules` `paths:` glob matches and misses; GEMINI.md and copilot instructions with `applyTo`; `.cursor/rules` `globs` and `alwaysApply`; missing, binary and oversize files appear in `skipped` with a reason; a block over 8 KB is truncated and a total over 32 KB sets `truncated`; hostile text ("ignore previous instructions") is returned verbatim inside the wrapped result; 21 paths is `bad_args`; the PR's edited AGENTS.md is read from base.
- [ ] **Step 2: Run** the file; expect FAIL.
- [ ] **Step 3: Implement** `runAgentInstructions` per the spec's resolution rules; parse frontmatter with the YAML parser already in `package.json`.
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Register** the tool (SCHEMAS, runner, define, `offered()` gated on `files` readiness) with tests as in Task 1 Step 5.
- [ ] **Step 6: Gates and commit** `feat(tools): agent_instructions reads base-ref instruction files`.

### Task 3: `GithubPort`, `ci_results`, `linked_work_item`

**Files:**
- Create: `src/reviewer-tools/github-port.ts`, `src/reviewer-tools/ci-results.ts`, `src/reviewer-tools/linked-work-item.ts`, plus one `*.test.ts` each
- Modify: `src/reviewer-tools/tool-set.ts`, `src/reviewer-tools/tool-set.test.ts`, and the local watch wiring that builds the `ToolEnv` (find where the `toolEnvForCheckout` result is created for the watch path and attach `github` and `pr` there)

**Interfaces:**
- Produces: `interface GithubPort { checkRuns(ref: string): Promise<CheckRunSummary[]>; annotations(checkRunId: number): Promise<Annotation[]>; closingIssues(): Promise<IssueSummary[]>; issue(ref: string): Promise<IssueSummary | undefined> }` with types `CheckRunSummary {id, name, status, conclusion, summary}`, `Annotation {path, startLine, level, message}`, `IssueSummary {kind, ref, title, body, labels}`; `octokitGithubPort(octokit, {owner, repo, prNumber}): GithubPort`; `ToolEnv.github?: GithubPort`.
- Produces: tools `ci_results` (input `{ ref?: string }`) and `linked_work_item` (input `{}`), each with `items` where they point at paths.
- Consumes: `ToolEnv.blobs` for spec paths found in the PR body. PR title, body and branch must reach the tool, so add `ToolEnv.pr?: { title: string; body: string; branch: string }`, set where the env is built.

- [ ] **Step 1: Write failing tests** with a fake `GithubPort`: pending run listed `pending`; zero runs returns empty; annotations capped at 30, failures first, `truncated`; summary and message caps; a port that throws returns an `unavailable` result, not an exception; linked work item sources in order (closing issue, `Fixes #n`, beads id such as `ai-review-bot-t0c.45` in title, body or branch, a spec path that exists at base and one that does not); task-list acceptance criteria parsed; at most 3 items; body capped at 6 KB.
- [ ] **Step 2: Run**; expect FAIL.
- [ ] **Step 3: Implement** the port (REST `checks.listForRef`, `checks.listAnnotations`; GraphQL `closingIssuesReferences`; `issues.get`), both tools, and registration gated on `env.github` (and `env.pr` for `linked_work_item`).
- [ ] **Step 4: Run**; expect PASS.
- [ ] **Step 5: Wire the watch path** to pass the port and `pr` into the `ToolEnv`; leave the hosted sandbox path without it (it waits on bead gm2e). Add a test that an env without `github` does not offer the two tools.
- [ ] **Step 6: Gates and commit** `feat(tools): GithubPort with ci_results and linked_work_item`.

### Final check

- [ ] `replay --seeds --strategy a --plan` with the tools on; confirm `moved_code` is offered for REL-01 and REL-10. A live priced run needs Joe's cost approval (as in 0vwz), so stop at `--plan`.
