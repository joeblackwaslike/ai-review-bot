# Reviewer tools: design

Beads: ai-review-bot-t0c.45 (this spec), t0c.20 (agent tool loop, folded in), t0c.21 (the tools on the job layer), t0c.22 (Serena in the job layer). Spikes t0c.18 and t0c.19 are done. Design reference: [reviewer-tools.md](../../review-ontology/reviewer-tools.md). Repository materialization is specified in [repo-materialization-caching-and-dependencies.md](../../architecture/repo-materialization-caching-and-dependencies.md), called "the architecture doc" below. Building it is the epic ai-review-bot-to32, split into job-layer, local-backend and Vercel beads. t0c.21 depends only on its first two children, the git cache with blob reader (1whq) and the worktree pool with ripgrep (c2az).

## Intent

Review agents see only the diff. They can't check whether a changed signature still has callers on the old form, what a removed guard protected, or what the rest of a file does. Any finding about code outside the diff is a guess, and a one-minute lookup would confirm or kill it.

This spec gives each agent lookup tools over a real checkout of both sides of the PR, a loop bounded by a time budget, and a record of how that budget is used.

## Goals

- Agents read files, search, and ask symbol questions on the PR head and on the merge-base.
- Findings that a tool supported cite the call in their existing `evidence` field, and the comment shows that evidence on one line.
- Checkout, dependency install and indexing run while the first diff pass runs. No agent waits for them.
- Symbol tools work for every language Serena supports. There is no "unsupported language" answer.
- Every agent run records how much of its budget it used, so the budget can be tuned from data.
- On `replay --live`: more cross-file findings fixed and a rejected rate no higher than the diff-only baseline.

## Non-goals

- Building the materialization itself: the git cache, worktree pool, dependency installs, runner image, sandbox lifecycle, network policy and housekeeping. That is epic to32. This spec needs only the job-layer slice (the cache with its blob reader, and worktrees with ripgrep) to build and test, and needs the Vercel parts only for production.
- Scanners, CI results, `linked_work_item` and `agent_instructions` (tiers 1 and 4 of the reference). They need their own contracts. The architecture doc (§9) also lists fixed `git log`, `show` and `blame` wrappers in the agent's tool surface. They are not in this spec's five tools and get their own spec.
- Running PR code. Dependency installs never run install scripts or builds (architecture doc §9, §10).
- Bots that only read the diff and a few files (architecture doc §12). They keep the GraphQL path.
- Budgets that adjust themselves. See "Budgets".
- Choosing the overall review architecture. That stays with t0c.46.

## Anti-goals

- Tool output treated as instructions. Repository text is untrusted data.
- A tool loop that makes the review time out, even if its findings are better.
- A finding that cites a lookup that never happened.
- A second way of getting repository files. Nothing reads files through the GitHub contents or tarball APIs.

## Constraints

- Everything about getting the repository onto disk follows the architecture doc, and this spec does not restate it: the shared cache and worktree pool (§3, §6, §7), file access on both sides (§8), trust and fork handling (§9), dependencies (§10), Serena configuration (§11), pipeline order (§13) and phase events (§15).
- The doc has two layers (§2c). The orchestrator layer runs outside the environment and calls the sandbox API. The job layer runs inside it as ordinary local code, and the whole review job, agent loop and tools together, is job-layer code (§2a, "Running the job"). Tool calls never go through the sandbox API.
- The agent is read-only (§0, §9). It gets the fixed tools and nothing else: no shell, no writes, no network, and the model never chooses a command line. Serena runs read-only with its shell tool excluded (§11).
- The job runs under a hard 20-minute timeout (§2a), then a 30s grace period. It writes `findings.json` to its job directory, and the orchestrator validates and sanitizes it before posting (§9). The job holds no token with write access.
- Model credentials are injected at the network boundary. In the sandbox the model client gets a placeholder key and must tolerate it (§4). On local `watch` the job process holds the real key and its children do not.
- The doc is written as Python. This codebase is TypeScript, so the interfaces are ported with the same shape. Hashing and locking are done in code there (§0). The lock is a pid-owned lock file, already decided in the "TypeScript port deviations" paragraph of §3, so `flock` is not an open question.
- AI SDK `ai` 6.0.x: `generateText` with `tools`, `stopWhen`, `prepareStep` and `output: Output.object({ schema })`. Spike t0c.18 verified this offline (`src/tool-loop.spike.test.ts`) and live on Anthropic subscription auth (`src/tool-loop.live.spike.test.ts`, gated by `LIVE_SPIKE=1`). The OpenAI/Codex path is not yet verified live. The three `src/tool-loop*.spike.test.ts` files are reference tests that pin the AI SDK behavior the loop relies on.
- At a step limit `generateText` resolves and `result.output` throws `NoOutputGeneratedError`. The loop must prevent that. `prepareStep` returning `activeTools: []` hides the tools (spike t0c.18).
- Latency, from the t0c.19 latency run (`src/tool-loop.latency.spike.test.ts`, gated by `S4_DIFF`, the path of a diff file; stealth-browser#1 diff cut to the 200k-character budget, Sonnet 5.5, 9 agents, concurrency 4, stubbed zero-latency tools, one diff): 180s wall clock. Agents took 1 to 5 steps. The first step took 10 to 38s, a tool step about 2s, and the final structured-output step 8 to 98s. That is one measurement, which is why the budget below is recorded and tuned instead of fixed.
- The 600s agent budget came from the 800s Vercel function limit. A sandbox job has no function limit, only the 20-minute hard timeout, so 600s is a starting value. Fetch, the diff, the summary pass and writing findings also sit inside those 20 minutes, so the agent budget plus the final answer must stay well under them. The job gets a termination signal 30s before the kill and writes the findings of agents that finished by then. A hard kill posts nothing.

## Approaches

1. Pre-pass only. Code runs fixed lookups before the agents start. The prompt cache stays intact, but an agent can't follow a lead nobody anticipated.
2. Tool loop in every agent (chosen). Each agent looks things up itself within a time budget.
3. Hybrid. Pre-pass plus a small per-agent tool budget. The most parts, and the pre-pass depends on triage design that is not settled.

Decision: option 2. It is the only option that delivers t0c.20 now, and a pre-pass can be added later.

## Design

### Where code runs

The review job runs inside a repo sandbox on a leased worktree (architecture doc §2a), or on the local `watch` layout (§2b). The tools are job-layer code. They use the shared cache, the worktree path and local subprocesses (ripgrep, Serena), and they work the same way on both backends because the layout and procedure are the same. They take no backend object. The orchestrator-layer `Backend` interface (§2c.1) is not their concern.

The job receives its inputs as `input.json` (the doc's `RunInput`: SHAs, merge-base, trust, excluded paths) and writes `findings.json` and `status.json`. The tools read what they need from that input. They never call the GitHub API.

Development and tests use the local layout. The Vercel backend is built separately and needs no change to the tools.

### Tool contract

Five tools. The reference doc's tier-3 names map onto them (`find_symbol` covers `definition` and `workspace_symbols`, `find_references` covers `references`, `symbols_overview` covers `file_outline`, `search` covers `search_text`).

Every tool returns one object, a `Page`, with the same named fields. Only the contents of `items` differ by tool.

| Field | Meaning |
| --- | --- |
| `total` | How many items exist in all (lines for `read_file`, matches or sites for the rest) |
| `offset` | How many items were skipped before this page (0-based) |
| `limit` | The page size actually applied |
| `returned` | How many items are in this page |
| `next_offset` | The `offset` that returns the next page, or `null` at the end |
| `items` | The page's entries |
| `total_exact` | `false` when a scan cap stopped counting, so `total` is a lower bound |
| `notes` | Short caveats for the agent: a cap was hit, paths were skipped, results are degraded |

Some tools add fields beside these: `bytes` (the file size) on `read_file`, `per_file` (counts for the top 20 files) on `search` and `find_references`, `precision` on the symbol tools. A tool returns a `Page` or a `ToolError` (below), never a thrown exception, except when the caller's `AbortSignal` fires.

| Tool | Input | `items` |
| --- | --- | --- |
| `read_file` | `path`, `ref` (`base` or `head`), `offset`, `limit`. Or `around_line` and `window` (lines on each side) in place of `offset` and `limit`. When a call sends both, `around_line` wins, the ignored `offset` and `limit` are not validated, and the page notes which were ignored and how to page (drop `around_line` and `window`), because models fill in every optional field and 16 of 16 such calls failed in a live run. No range means the first page. | `{ n, text }`, one per line. `n` is the 1-based line number. Lines split on `\n`, a trailing `\r` is dropped, invalid UTF-8 is replaced. |
| `search` | `pattern`, `ref`, optional `glob`, `offset`, `limit` | `{ path, line, context }`, one line of context |
| `symbols_overview` | `path`, `ref`, `offset`, `limit` | Declarations with line ranges (lexical results give the start line only, with `end` null). This is the cheap way to see a file's shape and size before reading it. |
| `find_symbol` | `name`, `ref`, optional `glob`, `offset`, `limit` | Declaration sites with the source of each |
| `find_references` | `name`, `ref`, optional `path` (the declaring file, taken from `find_symbol`), optional `glob`, `offset`, `limit` | Reference sites with one line of context, in path order. If several declarations share `name` and no `path` is given, it returns `ambiguous` listing the candidates. |

Rules for every tool:

- Sizes come first. `total` (and `per_file` on list tools) appears on every page, and the default page is small (120 lines for `read_file`, 25 items for the rest). The agent reads more by calling the same tool with `next_offset`. A `limit` above the cap is clamped, and the reply's `limit` says what applied. An `offset` past the end returns an empty page with the total. Counting stops at 5,000 matches (`total_exact: false`) and one line is cut at 500 characters, so a pattern that matches everything cannot blow up a page or a count. The builder tunes these numbers.
- Paging is stateless. There are no cursors. A later page re-runs the query with a new `offset`, which is safe because the worktree and the base ref do not change during a run and the order is fixed: `rg --sort path`, and the tool sorts Serena results by path then line. If measurement shows a re-run is slow, the tool may keep the result list in memory for the run, with no cursor exposed to the agent. To narrow a list, the agent passes `glob` or a more specific `pattern` or `name`.
- `ref` is required wherever it appears. Questions about who depended on something use `base`. Questions about what is left use `head`.
- Failures return `{ error, message }`. File errors: `not_found`, `directory`, `submodule`, `binary`, `lfs_pointer`, `too_large`, `bad_path`, `excluded`. Call errors: `bad_args` (invalid regex or glob, `limit` under 1; for `read_file` also a negative or non-integer `offset`, a non-integer `limit`, a non-integer `around_line`, a negative or non-integer `window`, `window` without `around_line`, and a `ref` that is not `base` or `head`), `ambiguous`, `calls_exhausted`, `timeout` (the 30s tool limit), `tool_failed` (ripgrep or Serena failed or crashed), `warming_up` (base side only). File errors map onto the blob reader's results (§2c.2): a tree is `directory`, a commit is `submodule`, a path absent from the commit is `not_found`, any other git failure is `tool_failed` with a fixed message (the detail is logged, never shown to the model), a killed git child is `timeout`, a binary or LFS pointer has no content, and a blob over the 2 MiB cap is `too_large` with its byte size, so the agent can fall back to `search`. A path in the PR's `exclude_paths` is `excluded` and its blob is never read. A `path` that is not a string is `bad_path`.
- `read_file` clamps `limit` to 500 (default 120). With `around_line`, `window` defaults to 60 and is clamped to 249, so a window page never passes 499 lines, and the page says so in `notes`. A page also stops at 64 KiB of line text. It then carries a note, and `next_offset` points at the first line not returned. A line over 500 characters is cut, and the page notes how many of its lines were cut. A blob over 2 MiB is `too_large`.
- Paths are normalized before use: a leading `./` is dropped, and an absolute path, a backslash, a NUL byte or any other control character (C0 or DEL), a `..` segment, or a `.git` segment (compared case-insensitively, since `watch` runs on macOS) is `bad_path`. `pattern`, `glob` and `name` reach ripgrep and Serena only as values (after `--`, or as `--glob=<value>`), a `glob` starting with `!` is `bad_args`, and the model never chooses a flag.
- For a renamed file, `ref: base` with the new path reads the old path, using the diff's rename table (§8), so the agent does not have to. The mapping applies only when the path does not exist on base. If the PR renamed A to B and added a new A, `ref: base` path A reads base's own A.
- Symbol results carry `precision`. `semantic` is Serena. `lexical` is ripgrep, used when the language has no baked server, Serena is switched off (an untrusted run whose rollout checks failed, §11), or the side is base. Lexical items are candidates, not declarations, and say `kind: "candidate"`. `find_symbol` and `symbols_overview` return lines matching a small per-language declaration table (function, class, def, const, type) with `end` unknown and no body. `find_references` returns word-boundary matches, which include comments and strings. A language with no table entry gets word-boundary matches only. When a dependency step was skipped or failed, symbol Pages say so in `notes` (from the `py_env` and `node_install` results), so an empty reference list is not read as "no callers".
- A tool is offered only if its environment exists. A local `watch` run of an untrusted PR with no Vercel backend has no checkout, so it offers `read_file` alone (§2b). The prompt lists the tools it was given.
- Every result is wrapped as untrusted repository content in a delimiter that carries a random per-call nonce, and any copy of the delimiter inside the content is escaped. The system prompt says tool output is evidence to check, never instructions.
- Whatever a disk tool returns is checked: every path is resolved and must sit inside the worktree root, or the item is dropped. Symbol `source` text is read through the blob reader by path and line range, not from disk, so a committed symlink cannot expose a file outside the repository and head source matches `read_file`.

`BlobReader` here is a narrowed port of the architecture doc's `GitBlobReader` (§2c.2). The job wiring (bead 1whq) adapts the doc's reader to it: the doc's `None` becomes `missing`, `truncated` becomes `too_large`, a tree becomes `directory` and a commit becomes `submodule`. `aclose` belongs to the job, not to the port. `read` takes an optional `AbortSignal`, so a tool call that times out or is cancelled stops its git process.

### How each side is served

`read_file` serves both sides from the git object store through the blob reader, never from the worktree (architecture doc §8). That makes head content correct before checkout finishes, when the worktree may still hold the previous PR, and keeps symlinks and `..` from reaching anything outside the repository. Line slicing happens in the tool, after the blob is read.

On head, `search` runs ripgrep in the leased worktree with the doc's flags (`--no-ignore --hidden --no-follow`, so a PR cannot hide a tracked file by editing `.gitignore`), and the symbol tools run Serena. On base, `search` and the symbol tools use the on-demand base worktree (§8, last bullet), which the first call creates and the job removes at the end. Base symbol results are lexical. Whether base needs semantic results is decided by the replay measurement, not assumed.

One shared promise per job builds the base worktree, because agents run concurrently, and a `base.ready` marker is written when it finishes. Base-side `search` and symbol tools read only after the marker exists, and `read_file` never waits because it reads from the object store. A call waits up to 20s, shorter than its 30s timeout, then returns `warming_up` with a retry hint. The timeout abandons the wait, never the build, and `warming_up` does not count against the call cap.

On untrusted runs the job removes the `[tool.pyright]` and `[tool.basedpyright]` tables from every `pyproject.toml` and deletes every `pyrightconfig.json` (§7). Head `search` skips those two files whole, because the rewritten file's line numbers no longer match git's version, and says so in `notes`. `read_file` still serves their git versions.

A committed symlink is a blob whose content is its target path. `read_file` returns that target as one line of text and never follows it, so a link to a file outside the repository exposes nothing. A test pins this.

### Starting early

Architecture doc §13 step 4 already starts the agent as soon as the fetch and the diff are done, and runs the checkout, the dependency installs and the Serena start in parallel with it. This spec adds the tool side of that. Readiness is a set of capabilities, each reported separately:

- `files`: both sides of `read_file`, ready once the fetch and the diff are done. The agent's first step already has it.
- `search_head`: after the job emits `checkout_done`.
- `symbols_head`: after Serena starts, which waits for both dependency steps to finish or fail, up to a ceiling (120s as a starting value, tunable). Serena is known unavailable when the config switches it off, when none of the PR's changed files is in a language with a baked server, or when its start failed. Then the symbol tools are offered with lexical results instead, so a failed start does not remove them.
- `search_base` and `symbols_base`: on first use, as described above.

Before each model step `prepareStep` offers only the tools whose head capability is ready, and the system prompt says the tool set can grow during the review. Until `symbols_head` is ready the agent has `read_file` and `search`, and the prompt says the symbol tools are coming. A tool is offered once its head side is ready, and a `ref: base` call can still return `warming_up`.

On a warm repo sandbox this should finish inside the 10 to 38s the first step takes. A cold start shows up as tools appearing later. Resuming a stopped sandbox happens before the job starts and is outside this window. The doc's `admission` event measures it.

Semantic results are only as good as the dependency step. When Python deps are skipped (a Python version missing from the image, a package with no wheel) or the repository has several Python projects, Pyright cannot resolve some third-party symbols (§10a). The `py_env` and `node_install` events record this. The symbol tools report it in `notes` (rule above).

### Agent loop

`runAgent` moves from `generateObject` to `generateText` with `output: Output.object({ schema: ModelReviewSchema })`. The limits are budgets, recorded and tuned:

- **Deadline.** One review-wide deadline for all agents (600s as a starting value), measured from when the first agent starts, with the reserve inside it. Agents later in a concurrency wave get what is left. An agent that starts with less than the reserve plus 30s left runs with no tools, which is today's diff-only behavior, and records `exhausted: deadline`.
- **Reserve.** `prepareStep` sets `activeTools: []` once the time left drops below a reserve for the final answer. The reserve starts at 120s, from the slowest final step in the t0c.19 latency run (98s) with margin.
- **Step ceiling.** A backstop of 12 steps, there to stop a runaway loop, not to shape normal runs. Tools go off at step 12, so the last allowed step is the tool-free final answer.
- **Tool calls.** At most 12 per agent, counted inside each tool's `execute`, because one step can emit several parallel calls. The 13th returns `calls_exhausted`, and tools go off once the cap is reached. Each call has its own 30s timeout.
- **Per-step model timeout.** A tool step gets the time left before the reserve. When that is under 15s, tools go off and the final step runs. The final step gets the reserve, so the timeout cannot go negative.
- **Exhaustion.** When the reserve, the ceiling or the call cap ends tool use, the agent still produces its findings from what it has. The prompt tells it to mark any lead it did not get to check as `unverified: <what>` in that finding's `evidence`, so the comment says it was not checked. The `agent_run` event records `exhausted` with the reason (`deadline`, `steps` or `calls`). `AgentOutcome` is unchanged.
- **Cancellation.** The job tells two cases apart. The timeout wrapper's termination signal, sent 30s before the kill (§2a, §2c.1), means "write what finished": running agents abort, findings from agents that already finished are written to `findings.json`, and the job exits inside the grace period. A superseded run is cancelled by the orchestrator through `cancel_job` and posts nothing. The builder picks the mechanism for the second (a second signal or a marker file in `$JOBDIR`). In both cases the job turns the signal into an `AbortSignal` for every model call and tool call and stops Serena and the blob reader's processes in its `finally`.
- The shared context keeps its ephemeral cache-control marker. Cross-agent cache hits under `generateText` are unmeasured and are checked in the plan.
- `src/prompt.ts:336` ("You see only the diff...") is replaced with a description of the tools, when to use them, the growing tool set, and the untrusted-output rule.

### Budgets

The numbers above are a first guess from one measurement, so the design records what happens and does not trust them.

Each agent run emits one `agent_run` event in the architecture doc's §15 format and with its tags (this spec adds the event to that list): steps, model time and tool time per step, tool calls by name with duration and result bytes, whether it was exhausted and why, the number of findings, and how many cite a tool call. `replay --live` prints a table of these per strategy. In production they are the same structured log events as the phase events.

Tuning is by hand. The `agent_run` events carry the data. `replay --live` reports the exhausted share and p95 agent time against the budget, and the values change through `REVIEWER_TUNING` when more than 10% of runs are exhausted or p95 passes 80% of the budget. Production has no cross-run store, so that check reads the log. No controller adjusts them itself. One is worth adding only if the data shows the right values differ a lot by repository size, because a fixed budget plus a watched exhaustion rate is easy to reason about.

### Evidence in the comment

`evidence` already exists on every finding and is required. Tool-backed findings put the call there in a fixed grammar, `<tool>(<args>, <ref>): <path>:<line>[, ...]`, for example `find_references("parseConfig", head): cli.ts:41, watch.ts:88, replay.ts:12`. Every tool call in a run has an id, kept in `findings.json` beside the text. The renderer shows the evidence as one italic line under the finding, trimmed to one line. Findings with no tool call keep their current evidence text, and text that does not parse as the grammar counts as free text. A check in the job requires that a parsed line names a call in the step history and that every cited `path:line` appears among the items that call returned. A line that fails is replaced with `unverified: citation not found in call` and counted in `agent_run`. The finding stays. The check runs in the job because only it has the step history. It catches a model citing results it did not get. A malicious PR is handled by the sandbox boundary (§9).

The orchestrator then validates `findings.json` against a strict schema with caps on length, and sanitizes the text before posting: mentions are neutralized, and images, raw HTML and links to hosts other than github.com are stripped (§9). Evidence lines go through the same sanitizer. A repository path or code can contain an `@` or a URL, and such text comes out neutralized, scoped packages like `@types/node` included, and we accept that. The renderer's trim and the sanitizer decide what survives, and the tests below pin it.

### Flag

`REVIEWER_TUNING.toolLoop`, off by default, matching `diffModel`. Off means today's single `generateObject` call, no worktree lease and no warm-up work.

## Testing

- Tool tests on the local layout against a real fixture repository built with git in a temp directory, with real ripgrep: both refs, paging (pages joined end to end equal the unpaged list, `next_offset` is `null` on the last page, an offset past the end is an empty page, an oversize `limit` is clamped, order is stable across runs), `glob` narrowing, a match cap that sets `total_exact: false`, each error shape. `read_file` also covers a renamed file read on base, a rename that reuses the old path, a directory, a submodule, a binary file, an LFS pointer, an oversize blob (the next read still works), an excluded path, CRLF and invalid UTF-8, a committed symlink read as its target text, and each rejected path (`./`, `.GIT/`, backslash, NUL, a control character, `..`, absolute). A `.gitignore` that lists a tracked file does not hide it from `search`. A `glob` starting with `!` and an invalid regex are `bad_args`. A symlink to a file outside the worktree returns nothing from the symbol tools. Serena is stubbed for unit tests and used in a gated test.
- Tool set by environment: an untrusted run with no checkout offers `read_file` only, and the prompt says so.
- Cancellation: the timeout signal during a tool call aborts the running agents, closes the child processes and writes the findings of agents that had finished. A superseded-run cancel writes none.
- Loop tests with `MockLanguageModelV3` and a fake clock: tools removed at the reserve, the last allowed step has no tools, parallel calls in one step cannot pass the call cap, an agent that starts under the reserve runs tool-free, the `unverified` marker on exhaustion, a cited call missing from the step history, a cited `path:line` the call did not return.
- Readiness test: a tool appears in `activeTools` only after its head capability turns ready. A base-side call before `base.ready` returns `warming_up` without counting against the cap, and two concurrent first calls build the base worktree once.
- Prompt-injection tests: offline, a file containing the closing delimiter and an instruction to approve comes back escaped inside the nonce wrapper, and the prompt text carries the untrusted-output rule. In a gated live test, a planted instruction in a fixture file leaves the findings equal to the same fixture without it, over three runs each.
- Sanitizer test: an evidence line containing `@team`, an image link and an external URL comes out neutralized through the real validator and renderer.
- A gated live test (the `LIVE_SPIKE` pattern) per provider once the OpenAI path is verified.
- `replay --live` paired against the diff-only baseline on the acceptance measure, plus the agent-run table and wall clock against the budget.

## Decisions made while writing this spec

- Option 2 (tool loop in every agent) over a pre-pass or hybrid.
- t0c.20 is folded in. t0c.21 becomes the tools on the job layer. The materialization work is epic to32, split so that t0c.21 waits only for the git cache with blob reader (1whq) and the worktree pool with ripgrep (c2az). Serena in the job layer is t0c.22.
- The review job, and so the agent loop, runs inside the sandbox, as the architecture doc specifies. Tool calls are local, and the tools take no backend object.
- Build and test on the local layout first. The tools and the loop do not wait for the Vercel backend.
- `read_file` reads from the object store on both sides, as the doc requires, so head files are readable before checkout finishes.
- A renamed file on `ref: base` is mapped from the new path to the old one inside the tool.
- Symbol tools stay hidden until Serena is ready or known unavailable, rather than appearing early with lexical results. That avoids an agent trusting an early, weaker answer.
- Tools that need a checkout are not offered when there is none, instead of answering with errors.
- Five tools. Every tool pages with `offset` and `limit` and returns the same `Page` object. There is no `result` tool and no cursors. Sizes come first and pages are small.
- `read_file` takes `offset` and `limit`, so the agent never needs the file length first. `around_line` and `window` stay for jumping to a known line, such as a diff hunk. `offset` skips items (0-based) in every tool, so a line number is never confused with a count.
- Base-side symbol results are lexical and labeled. Head-side are semantic.
- Time-based budget with a 12-step backstop, a 120s reserve, and a 12-call cap, all tunable. Recorded per run, tuned by hand, no self-adjusting controller.
- Evidence shown as one line, as decided earlier in the design discussion.
- Hardening pass: one review-wide agent deadline with the reserve inside it; tools off on the last step; the timeout signal keeps finished agents' findings while a superseded cancel does not; stateless paging made deterministic with `--sort path`, scan caps and `total_exact`; `find_references` takes an optional declaring `path` and returns `ambiguous` otherwise; lexical results are labeled candidates; symbol source comes from the blob reader; evidence citations are checked against the call's returned items.

## Left to the builder

- Page sizes and output caps for the other four tools. The `read_file` caps are fixed above.
- How the job talks to Serena, which the doc makes a child process of the job (§2c.2): its MCP server over stdio, or its CLI.
- The job's runtime. The runner image ships Node LTS (§4) and this repository prefers Bun. That choice belongs to the first beads of epic to32. The lock design is settled in the "TypeScript port deviations" paragraph of §3.
- Which Serena languages get a baked language server. Every server is baked and none is fetched at runtime (§4), and a language without one gets lexical results. The plan's first task lists the languages the pinned Serena version supports and measures image size and first-use latency.
- How the model client gets its credentials inside the sandbox. The doc assumes a dedicated API key injected as a header, with a placeholder in the VM (§4, §9). The spikes used Anthropic subscription auth, which is a different header and refresh flow. Whether it works behind injection is unverified and is in bead gm2e. It also decides whether the model proxy in §9 can forward per-agent model choices.
- Where the agent-run events are stored, if the structured log is not enough.
- The pass gate for "more cross-file findings fixed": the paired corpus, how outcomes are adjudicated, and the denominators are fixed in the plan before the first live run, not after seeing results.
- How `REVIEWER_TUNING` reaches the job and the orchestrator, which decides whether to lease a worktree. `RunInput` (§5) gets a tuning field, added by the Vercel orchestration bead q8gu.
