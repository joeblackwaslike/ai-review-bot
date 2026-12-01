# Reviewer Tools Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Give each review agent five read-only repository tools and a time-budgeted tool loop, behind `REVIEWER_TUNING.toolLoop` (off by default).

**Architecture:** Tools are job-layer code in `src/reviewer-tools/`. They consume three ports (`BlobReader`, `Workspace`, `SymbolBackend`) that the job-layer beads (1whq, c2az, t0c.22) implement. This plan builds against the ports with a real git fixture repo and real ripgrep, so it needs no sandbox. `runAgent` gains a second path (`generateText` with `Output.object`, `prepareStep`) used only when the flag is on.

**Tech Stack:** TypeScript, Vitest, `ai` 6.x (`generateText`, `Output`, `prepareStep`, `MockLanguageModelV3`), zod, ripgrep, pnpm, Biome.

**Spec:** `docs/superpowers/specs/2026-11-28-reviewer-tools-design.md`
**Scaffold:** not a new project. It extends the existing `ai-review-bot` repository.

## Global Constraints

- Five tools only: `read_file`, `search`, `symbols_overview`, `find_symbol`, `find_references`. No `result` tool, no cursors. Every tool returns a `Page` or a `ToolError`, never throws.
- `Page` fields: `total`, `offset` (0-based), `limit`, `returned`, `next_offset` (`null` at the end), `items`, `total_exact`, `notes`. Extras: `bytes` on `read_file`, `per_file` (top 20) on `search` and `find_references`, `precision` on symbol tools.
- Defaults 120 lines (`read_file`) and 25 items (others). `read_file` clamps `limit` to 500, defaults `window` to 60 and clamps it to 249, stops a page at 64 KiB of line text with a note and a `next_offset` at the first line not returned, notes how many lines were cut at 500 characters, and returns `too_large` over 2 MiB. Counting stops at 5,000 matches. One line is cut at 500 characters. A `limit` above the cap is clamped.
- `read_file` reads the git object store on both sides, never the worktree. Slicing happens after the read. `n` is the 1-based line number. `around_line` and `window` replace `offset` and `limit`; when a call sends both, `around_line` wins and the page notes that `offset` and `limit` were ignored.
- ripgrep runs the architecture doc's flags plus `--sort path`, as `rg --no-ignore --hidden --no-follow --sort path --glob '!.git' --glob '!**/node_modules/**' --glob '!.serena/**' -- <pattern>` with `cwd` at the worktree. `pattern`, `glob` and `name` reach it only as values; a `glob` starting with `!` is `bad_args`.
- Error codes: `not_found`, `directory`, `submodule`, `binary`, `lfs_pointer`, `too_large`, `bad_path`, `excluded`, `bad_args`, `ambiguous`, `calls_exhausted`, `timeout`, `tool_failed`, `warming_up`.
- Paths: drop a leading `./`; absolute, backslash, NUL or any other control character, `..` segment, or a `.git` segment (case-insensitive) is `bad_path`.
- Loop: one review-wide agent deadline (600s start), reserve 120s inside it, 12-step ceiling with tools off on step 12, at most 12 tool calls counted inside `execute`, 30s per call, tools off when under 15s remain before the reserve, an agent starting with less than reserve plus 30s runs tool-free.
- Tool output is wrapped in a delimiter with a random per-call nonce; copies of the delimiter inside content are escaped.
- No comments in code except where nothing else works. No banner comments. Docstrings on exported functions. Tests are named by behavior. Named exports, `.js` extensions on relative imports.
- Gates after every task: `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm config:check`.

## Review Focus

- Paging twice (`next_offset`) then joining the pages equals the unpaged list, and order is identical on a second run.
- A committed symlink pointing outside the worktree never returns outside text from a symbol tool.
- Two concurrent first calls on `ref: base` build the base worktree once; a call before `base.ready` returns `warming_up` and does not use a call.
- Eight parallel tool calls in one step cannot pass the 12-call cap.
- An evidence line citing a `path:line` the call never returned becomes `unverified:` and the finding stays.

---

### Task 0: Serena survey and the pass gate

**Files:**
- Create: `docs/replay/tool-loop-gate.md`

- [ ] **Step 1:** Run the pinned Serena version once (as the architecture doc's image build does) and list in the file the languages it supports and the language server each uses. Record first-use latency per language server on this machine. Image size is measured when the runner image (bead t5ef) exists; leave a marked line for it.
- [ ] **Step 2:** In the same file write the gate. Corpus: every replay fixture that has author outcomes. Pairing: the same PRs through the diff-only baseline and the tool loop. Denominators: findings with a recorded outcome (fixed or rejected). Pass: more cross-file findings fixed in total, and a rejected share (rejected over fixed plus rejected) no higher than the baseline's. The gate is fixed before any live run.
- [ ] **Step 3:** Commit `docs(replay): fix the tool loop pass gate and record Serena language support`.

### Task 1: Types, ports, paging and path rules

**Files:**
- Create: `src/reviewer-tools/types.ts`, `src/reviewer-tools/paging.ts`, `src/reviewer-tools/paths.ts`, `src/reviewer-tools/git-env.ts`, `src/reviewer-tools/fixture-repo.ts` (test helper, excluded from `tsconfig.build.json`)
- Test: `src/reviewer-tools/paging.test.ts`, `src/reviewer-tools/paths.test.ts`, `src/reviewer-tools/git-env.test.ts`, `src/reviewer-tools/fixture-repo.test.ts`

**Interfaces:**
- Produces:
  - `type Ref = "base" | "head"`
  - `interface Page<T> { total: number; offset: number; limit: number; returned: number; next_offset: number | null; items: T[]; total_exact: boolean; notes: string[] }`
  - `interface ToolError { error: ToolErrorCode; message: string; detail?: string }` and `type ToolErrorCode` (the Global Constraints list)
  - `interface BlobReader { read(ref: Ref, path: string, signal?: AbortSignal): Promise<BlobResult> }` with `type BlobResult = { kind: "text"; text: string; bytes: number } | { kind: "directory" | "submodule" | "binary" | "lfs_pointer" | "missing" } | { kind: "too_large"; bytes: number }`
  - `interface Workspace { headRoot: string; baseRoot(): Promise<string | "warming_up">; renamedFrom(path: string): string | undefined; excluded(path: string): boolean; skippedPaths: string[]; trusted: boolean; degraded?: string[] }`
  - `interface SymbolBackend { available(): "ready" | "unavailable" | "starting"; symbols(path: string): Promise<Declaration[]>; find(name: string, opts: { path?: string }): Promise<Declaration[]>; references(decl: Declaration): Promise<Site[]> }` with `Declaration = { name: string; path: string; line: number; end: number | null; kind: string }` and `Site = { path: string; line: number; context: string }`
  - `paginate<T>(all: T[], opts: { offset?: number; limit?: number; defaultLimit: number; maxLimit: number; totalExact?: boolean; notes?: string[] }): Page<T>`
  - `normalizeRepoPath(path: string): { ok: true; path: string } | ToolError`
  - `safeGlob(glob: string | undefined): { ok: true; glob?: string } | ToolError`
  - `escapeGlobPath(path: string): string`, which escapes glob metacharacters and a leading `!` or `#` so a literal path matches only itself
  - `isolatedEnv(): NodeJS.ProcessEnv`, an allowlist env for git children (`PATH`, `TMPDIR`, `SYSTEMROOT` plus isolation settings), with no parent secrets and no repo-redirecting `GIT_*` variables
  - `makeFixtureRepo(files: Record<string, string | Buffer>, opts?: { symlinks?: Record<string, string>; second?: Record<string, string | Buffer | null>; gitlinks?: Record<string, string> }): Promise<{ dir: string; baseSha: string; headSha: string }>` building a real git repo with a base commit and a head commit. `gitlinks` maps a path to a commit sha and is kept in both commits.

- [ ] **Step 1: Write failing tests.** `paging.test.ts`: pages joined equal the list; `next_offset` is `null` on the last page; offset past the end is an empty page with the total; oversize `limit` is clamped and the reply's `limit` shows the cap. `paths.test.ts`: `./a.ts` becomes `a.ts`; each of `/etc/x`, `a\\b`, `a\0b`, `../x`, `.GIT/config`, `a/.git/x` is `bad_path`; a glob `!x` is `bad_args`.
- [ ] **Step 2:** Run `pnpm vitest run src/reviewer-tools` and see the failures.
- [ ] **Step 3:** Implement the types and the three functions. `makeFixtureRepo` uses `git init`, `git add`, `git commit` through `execFile` in a temp dir and creates symlinks with `fs.symlink`.
- [ ] **Step 4:** Run the tests; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): add page types, ports, paging and path rules`.

### Task 2: `read_file`

**Files:**
- Create: `src/reviewer-tools/read-file.ts`, `src/reviewer-tools/git-show-reader.ts` (`BlobReader` over `git cat-file`, used by the `read_file` tests now and by the replay CLI in PR 6; the job uses bead 1whq's reader)
- Test: `src/reviewer-tools/read-file.test.ts`, `src/reviewer-tools/git-show-reader.test.ts`

**Interfaces:**
- Consumes: `BlobReader`, `Workspace`, `paginate`, `normalizeRepoPath`
- Produces:
  - `interface ReadFileInput { path: string; ref: Ref; offset?: number; limit?: number; around_line?: number; window?: number }` and `type ReadFileResult = (Page<{ n: number; text: string }> & { bytes: number }) | ToolError`
  - `readFile(env: { blobs: BlobReader; ws: Pick<Workspace, "excluded" | "renamedFrom">; signal?: AbortSignal }, input: ReadFileInput): Promise<ReadFileResult>`
  - `gitShowReader(dir: string, shas: { baseSha: string; headSha: string }): BlobReader`, which rejects a sha that is not 40 to 64 lowercase hex characters

- [ ] **Step 1: Write failing tests** against `makeFixtureRepo`: first page of 120 lines with `n` starting at 1; `offset` and `limit` paging; `around_line` centers with `window`; both modes returns the `around_line` window with a note; CRLF lines lose `\r`; invalid UTF-8 is replaced; a renamed file on `ref: base` with the new path reads the old path; a PR that renamed A to B and added a new A reads base's own A; each of directory, submodule, binary, LFS pointer, oversize (the next read still works), excluded (blob reader never called), and each bad path returns its error code.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement `readFile`. Map `BlobResult` kinds to error codes, map `missing` to `not_found`, apply the rename rule only when the path is absent on base.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): add read_file over the object store`.

### Task 3: `search`

**Files:**
- Create: `src/reviewer-tools/search.ts`
- Test: `src/reviewer-tools/search.test.ts`

**Interfaces:**
- Consumes: `Workspace`, `paginate`, `safeGlob`
- Produces: `search(env: { ws: Workspace; signal?: AbortSignal }, input: { pattern: string; ref: Ref; glob?: string; offset?: number; limit?: number }): Promise<(Page<{ path: string; line: number; context: string }> & { per_file: Record<string, number> }) | ToolError>`

- [ ] **Step 1: Write failing tests** on the fixture repo with real ripgrep: matches carry path, line, one line of context; `per_file` has at most 20 files; a `.gitignore` listing a tracked file does not hide it; paging is stable across two runs; a 5,000-match cap sets `total_exact: false`; an invalid regex and a `!` glob are `bad_args`; a line over 500 characters is cut; on an untrusted workspace `pyproject.toml` and `pyrightconfig.json` are skipped and named in `notes`; `ref: base` when `baseRoot()` returns `warming_up` gives `warming_up`.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement with `execFile("rg", [...flags from Global Constraints, "--json" or "--vimgrep"], { cwd })`, parse, then `paginate`. Map a ripgrep exit status of 2 to `bad_args` for regex errors and `tool_failed` otherwise. Honor the abort signal.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): add search over ripgrep`.

### Task 4: Symbol tools with lexical fallback

**Files:**
- Create: `src/reviewer-tools/symbols.ts`, `src/reviewer-tools/lexical-symbols.ts`
- Test: `src/reviewer-tools/symbols.test.ts`

**Interfaces:**
- Consumes: `SymbolBackend`, `BlobReader`, `Workspace`, `search`, `paginate`
- Produces:
  - `symbolsOverview(env, input: { path: string; ref: Ref; offset?: number; limit?: number }): Promise<(Page<Declaration> & { precision: "semantic" | "lexical" }) | ToolError>`
  - `findSymbol(env, input: { name: string; ref: Ref; glob?: string; offset?: number; limit?: number }): Promise<(Page<Declaration & { source: string }> & { precision: "semantic" | "lexical" }) | ToolError>`
  - `findReferences(env, input: { name: string; ref: Ref; path?: string; glob?: string; offset?: number; limit?: number }): Promise<(Page<Site> & { per_file: Record<string, number>; precision: "semantic" | "lexical" }) | ToolError>`
  - `lexicalDeclarations(lang: string): RegExp | undefined` (small table: function, class, def, const, type for ts, js, py, go, rust)

- [ ] **Step 1: Write failing tests** with a stub `SymbolBackend`: semantic results sorted by path then line; `source` text comes from `BlobReader` by path and line range (not from disk); an item whose path resolves outside `headRoot` through a committed symlink is dropped; `find_references` with two declarations of one name and no `path` returns `ambiguous` listing both; with `path` it returns references; lexical mode (`unavailable`, base side, or no server) labels `precision: "lexical"`, items carry `kind: "candidate"`, `end` is `null`; a skipped or failed dependency step puts a note in `notes`; a language with no table entry returns word-boundary matches only.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement. Lexical `find_symbol` and `symbols_overview` use `lexicalDeclarations` through `search`; lexical `find_references` is a word-boundary `search`. Resolve every semantic path with `fs.realpath` and compare with `headRoot`.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): add symbol tools with a labeled lexical fallback`.

### Task 5: Tool set, readiness, wrapper and call ledger

**Files:**
- Create: `src/reviewer-tools/tool-set.ts`, `src/reviewer-tools/wrap.ts`, `src/reviewer-tools/ledger.ts`
- Test: `src/reviewer-tools/tool-set.test.ts`, `src/reviewer-tools/wrap.test.ts`

**Interfaces:**
- Consumes: Tasks 2 to 4
- Produces:
  - `createReviewerTools(env: ToolEnv): { tools: ToolSet; activeTools(ready: Readiness): string[]; ledger: CallLedger }` where `ToolEnv = { blobs: BlobReader; ws: Workspace; symbols: SymbolBackend; signal?: AbortSignal; maxCalls?: number }` and `Readiness = { files: boolean; search_head: boolean; symbols_head: boolean }`
  - `CallLedger { record(id: string, tool: string, input: unknown, returned: Array<{ path: string; line?: number }>): void; get(id: string): LedgerEntry | undefined; count(): number }`
  - `wrapUntrusted(content: string, nonce?: string): string`

- [ ] **Step 1: Write failing tests:** a tool appears in `activeTools` only after its head capability is ready; an untrusted workspace with no checkout offers `read_file` only; the 13th call returns `calls_exhausted` and eight parallel calls in one step cannot pass 12; `warming_up` does not count against the cap; every call gets an id and the ledger holds its returned `path:line` pairs; `wrapUntrusted` output contains a nonce that differs per call and escapes a copy of the closing delimiter inside the content; a 30s timeout returns `timeout`.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement `createReviewerTools` with each `execute` doing: count the call inside `execute`, race the 30s timer, run the tool, record the ledger entry, wrap the JSON result.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): assemble the tool set with readiness, call cap and ledger`.

### Task 6: Base worktree single-flight

**Files:**
- Create: `src/reviewer-tools/base-worktree.ts`
- Test: `src/reviewer-tools/base-worktree.test.ts`

**Interfaces:**
- Consumes: `Workspace.baseRoot`
- Produces: `createBaseWorktree(opts: { build: () => Promise<string>; markerPath: string; waitMs?: number }): { get(): Promise<string | "warming_up"> }`

- [ ] **Step 1: Write failing tests** with a slow fake `build`: two concurrent `get()` calls run `build` once; a call that times out at `waitMs` returns `warming_up` while the build continues; a later call returns the root; nothing reads the root before the `base.ready` marker file exists.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement one shared promise, write the marker after `build` resolves, race each `get` against `waitMs` (20,000 default, shorter than the 30s call timer so `warming_up` returns before the call times out).
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): build the base worktree once per job`.

### Task 7: Evidence grammar and check

**Files:**
- Create: `src/reviewer-tools/evidence.ts`
- Test: `src/reviewer-tools/evidence.test.ts`

**Interfaces:**
- Consumes: `CallLedger`
- Produces:
  - `parseEvidence(line: string): { tool: string; args: string; ref: Ref; cites: Array<{ path: string; line: number }> } | undefined` (grammar `<tool>(<args>, <ref>): <path>:<line>[, ...]`)
  - `checkEvidence(line: string, callId: string | undefined, ledger: CallLedger): { evidence: string; verified: boolean | "free_text" }`

- [ ] **Step 1: Write failing tests:** the spec's example line parses; text that does not parse is `free_text` and unchanged; a parsed line naming a call not in the ledger becomes `unverified: citation not found in call`; a cited `path:line` the call did not return does the same; a fully matching line stays and is `verified`.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement the parser with one regex and the check against `ledger.get`.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(reviewer-tools): check cited evidence against the call that returned it`.

### Task 8: The tool loop in `runAgent`

**Files:**
- Modify: `src/reviewer-tuning.ts` (add `toolLoop: boolean`, default `false`), `src/review.ts` (`runAgent` at line 641 and `RunAgentOptions`)
- Create: `src/reviewer-tools/loop.ts`
- Test: `src/reviewer-tools/loop.test.ts`, extend `src/reviewer-tuning.test.ts`

**Interfaces:**
- Consumes: `createReviewerTools`, `checkEvidence`
- Produces:
  - `RunAgentOptions` gains `tools?: ToolEnv` and `deadline?: { atMs: number }` (the review-wide deadline) and `flush?: AbortSignal` (the job's timeout signal)
  - `runToolAgent(args: { model: LanguageModel; messages: ModelMessage[]; tools: ReturnType<typeof createReviewerTools>; ready: () => Readiness; deadlineAtMs: number; now?: () => number; signal?: AbortSignal }): Promise<{ review: ModelReview; steps: number; exhausted?: "deadline" | "steps" | "calls" }>`
  - `AgentRunEvent = { skillPath: string; steps: number; modelMs: number[]; toolMs: number[]; calls: Record<string, { n: number; ms: number; bytes: number }>; exhausted?: string; findings: number; cited: number; unverified: number }`

- [ ] **Step 1: Write failing tests** with `MockLanguageModelV3` and a fake clock: `activeTools: []` once time left drops under the reserve; step 12 has no tools; the model timeout for the final step is the reserve and never negative; an agent starting under reserve plus 30s makes one tool-free call and records `exhausted: "deadline"`; the `unverified` marker survives into evidence; with `toolLoop` off `runAgent` still makes the single `generateObject` call (existing tests unchanged); the `flush` signal returns findings of agents that finished and aborts running ones; an `abortSignal` cancel returns `skipped`.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Implement `runToolAgent` with `generateText`, `output: Output.object({ schema: ModelReviewSchema })`, and a `prepareStep` that sets `activeTools` from `activeTools(ready())`, then `[]` at the reserve, at step 12, or when the call cap is reached. Keep the ephemeral cache-control marker on the shared context. In `runAgent`, branch on `REVIEWER_TUNING.toolLoop && options.tools`.
- [ ] **Step 4:** Run; expect PASS, and `pnpm test` shows the existing `runAgent` tests unchanged.
- [ ] **Step 5:** Commit `feat(review): run agents through the tool loop behind REVIEWER_TUNING.toolLoop`.

### Task 9: Prompt and evidence in the comment

**Files:**
- Modify: `src/prompt.ts` (line 336 and the agent system prompt builder), the renderer that shows `evidence`, `docs/` config reference for `toolLoop`
- Test: `src/prompt.test.ts`, the renderer's test file

**Interfaces:**
- Consumes: `checkEvidence`
- Produces: `buildAgentSystemPrompt` accepts `options.tools?: string[]` and lists the given tools, says the set can grow, and states the untrusted-output rule.

- [ ] **Step 1: Write failing tests:** with `tools: ["read_file"]` the prompt lists exactly that tool and says it is the only one; the prompt contains the untrusted-output rule and the `unverified: <what>` instruction; with no `tools` the prompt is byte-identical to today's.
- [ ] **Step 2:** Run and see FAIL.
- [ ] **Step 3:** Replace the "You see only the diff..." sentence conditionally and add the tool section. Run each finding's evidence through `checkEvidence` before rendering and show it as one italic line.
- [ ] **Step 4:** Run; expect PASS.
- [ ] **Step 5:** Commit `feat(prompt): describe the reviewer tools and the untrusted-output rule`.

### Task 10: Sanitizer and injection tests

**Files:**
- Test: `src/reviewer-tools/sanitize.test.ts`, `src/reviewer-tools/injection.test.ts`

**Interfaces:**
- Consumes: the existing orchestrator validator and sanitizer for `findings.json` if it has landed (bead gm2e); otherwise the sanitizer in the posting path.

- [ ] **Step 1: Write the tests:** an evidence line with `@team`, an image link and an external URL comes out neutralized through the real renderer and sanitizer, scoped packages such as `@types/node` included; a file whose text holds the closing delimiter and an instruction to approve comes back escaped inside the nonce wrapper offline; a gated live test (`LIVE_SPIKE`) runs a fixture with the planted instruction three times and three times without, and the findings sets are equal.
- [ ] **Step 2:** Run; offline tests should PASS once Tasks 5 and 9 exist, otherwise fix the gap in the owning task.
- [ ] **Step 3:** Commit `test(reviewer-tools): pin sanitizer output and prompt-injection handling`.

### Task 11: Replay measurement and gate

**Files:**
- Modify: `src/replay/` (a `tool-loop` strategy and the agent-run table in `replay --live`)
- Test: the replay strategy's test file

**Interfaces:**
- Consumes: `runAgent` with `tools`, the replay fixtures and their author outcomes

- [ ] **Step 1:** Re-read `docs/replay/tool-loop-gate.md` (committed in Task 0) and do not change it after seeing results.
- [ ] **Step 2: Write failing tests** for the strategy (it builds `ToolEnv` over a fixture checkout) and for the `agent_run` table printer.
- [ ] **Step 3:** Implement the strategy and the table: steps, model and tool time per step, calls by name, exhausted reason, findings, cited, unverified, per strategy.
- [ ] **Step 4:** Run `pnpm test`, `pnpm typecheck`, `pnpm lint`, `pnpm config:check`.
- [ ] **Step 5:** Run `pnpm replay --live` on the corpus per the gate and record the result in the gate file. Report a failed gate as a failed gate.
- [ ] **Step 6:** Commit `feat(replay): measure the tool loop against the diff-only baseline`.
