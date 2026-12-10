# Reviewer tools 2: moved code, agent instructions, CI results, linked work item

Bead: ai-review-bot-t0c.45 (this spec, in the sprint epic ai-review-bot-q2e6). Builds on [2026-11-28-reviewer-tools-design.md](2026-11-28-reviewer-tools-design.md), which shipped the five lookup tools (`read_file`, `search`, `symbols_overview`, `find_symbol`, `find_references`) and deferred these. Design reference: [reviewer-tools.md](../../review-ontology/reviewer-tools.md).

## Intent

An engineer reviewing a PR asks four things before commenting on a line that the five lookup tools cannot answer: was this code moved or is it new, what rules does the repo set for these paths, what do CI and the ticket say. Today the reviewer guesses all four. Findings on a moved function re-review old code as new (the failure in `00-origin.md`), a review can't check the repo's own AGENTS.md or CLAUDE.md unless the PR edits it, and a finding about a failing test or a missed requirement has nothing behind it.

## Goals

- `moved_code`: the reviewer can ask which files the PR renamed or copied and which blocks it moved, with source and destination ranges. It runs the git commands the context-building reference already defines (`git-diff-M`, `color-moved`, and `blame-C` for origin), so it needs no model of its own.
- `agent_instructions`: for a path, the instruction blocks that apply from the base branch, in precedence order, with source.
- `ci_results`: check runs for the head commit with conclusion, summary and annotations (file, line, message).
- `linked_work_item`: the issue or spec the PR says it implements, with title, body and acceptance criteria.
- A tool that cites a lookup follows the existing evidence rule: the finding's `evidence` names the call, and the call ledger verifies it.

## Non-goals

- `job_log`, `ci_artifact`, `blame`, `file_history`, `function_history`, scanners, `structural_diff`, `renames` (file renames come out of the same `git diff -M` that `moved_code` runs). Each is its own spec.
- External trackers (Jira, Linear). Sources are GitHub closing references, beads ids found in the PR text, and spec files the body links. More sources arrive through customization (t0c.47).
- Choosing the review architecture. That stays with t0c.46. These are tools; which agent calls them is not decided here.
- Turning `REVIEWER_TUNING.diffModel` on, or reading the diff model from the tool. The yu6 seed comparison (2026-12-07) did not show the notes helping, and the git commands answer the same question with less code. The diff model stays as it is.

## Anti-goals

- Tool output treated as instructions. Instruction files, ticket text and CI messages are untrusted data and go through `wrapUntrusted`. Instruction text that tries to steer the reviewer is returned as data and never obeyed.
- A PR that edits AGENTS.md reviewing itself against its own new rules.
- A tool that makes a review fail or time out. Every new tool returns a bounded result or an explicit `unavailable` result, never throws into the loop.

## Constraints

- Git commands run through argv (never a shell) with the isolated git environment the checkout already uses, and a per-command timeout and output cap.
- Tools live in `src/reviewer-tools/`. Adding one touches four places in `tool-set.ts`: the `SCHEMAS` entry, the `runners` entry, the `define(...)` entry and `offered()`. `evidence.ts` picks up the name from `TOOL_NAMES`.
- Per-session call budget (12) and per-call timeout (30 s) stay as they are. New tools count against the same budget.
- File reads go through `BlobReader`, never the contents API (spec of 2026-11-28, anti-goal).
- The tool layer has no GitHub client today. `ToolEnv` is git-backed and the job layer (`sandbox-job/main.ts`) holds no Octokit.

## Approaches considered

1. **All four through one new `GithubPort` on `ToolEnv`.** One seam, but it forces `moved_code` and `agent_instructions`, which need no API, to wait on a token being plumbed into the sandbox job.
2. **Split by what each needs (recommended).** `moved_code` runs git in the checkout and `agent_instructions` reads base blobs, so they ship with no new plumbing. `ci_results` and `linked_work_item` share a small `GithubPort` added in a later task. The sandbox job gets API access only for these two and only through the port.
3. **Run a pre-pass instead of tools.** Triage detects operations and code fetches everything into the shared prompt. Rejected for this spec: process-design.md leaves that choice to t0c.46, and tools work under either outcome.

Chosen: 2.

## Design

### `moved_code`

Powered by the git commands in [context-building.md](../../review-ontology/context-building.md), run in the checkout against `base...head`. Input: none, or an optional `path` filter. Three commands, in order:

1. **File renames and copies.** `git diff -M -C --find-copies-harder --name-status base...head` (`git-diff-M`). Yields `R092 old new` and `C..` lines: old path, new path, similarity.
2. **Moved blocks.** `git diff --color=always --color-moved=zebra --color-moved-ws=allow-indentation-change base...head` (`color-moved`), with all eight `color.diff.{old,new}Moved[Alternative][Dimmed]` keys set through `-c` to colors that differ from each other and from git's defaults for added, removed, context, fragment and meta lines. Checked on git 2.56: moved lines carry the configured code, and git's default added and removed lines are red and green, so red and green cannot serve as sentinels. The output is ANSI text, so the tool parses each line's SGR code, groups consecutive moved lines into blocks, and takes file, side and line range from the hunk headers (`core.quotePath=false` and `-z` on the name-status call keep paths literal). It pairs a removed block with an added block by hashing their whitespace-normalized lines, and reports the two ranges unpaired when no hash matches. Indentation-only changes still count as moved.
3. **Origin of added code, on request.** With a changed `path` and a line range of at most 200 lines, `git blame -w -M -C -C -C -L start,end head -- path` (`blame-C`), parsed from `--line-porcelain`. A line blamed to an older commit in another file is a move or copy. A line blamed to a commit inside the PR is new.

Safety: every git call is argv-only, runs with the isolated environment (no user or system config), and adds `--no-ext-diff --no-textconv` so a repository's attributes or config cannot launch a program. `path` must be one of the PR's changed files and the range two integers. Commit subjects and author names are never returned, only SHA and path, because they are untrusted text; all output still goes through `wrapUntrusted`. Each call has the tool timeout and a stdout byte cap, and hitting either returns a truncated result, not an error.

Output: file operations (status, old, new, similarity), moved blocks (source and destination range, line count), and for the blame mode each distinct origin commit with its path. At most 20 entries per list, largest first, with a truncation flag and the omitted count.

What it cannot see, and says so in the result's `notes`: a body that changed in transit shows as unmoved lines at the changed spots, and a renamed symbol is invisible unless its body lines survive unchanged (both from the reference's notes on `color-moved`). Whether a moved body is byte-identical is answerable from the pair of ranges with `read_file`. The `tree-sitter-diff` (difftastic) check is left out: the reference marks its machine-readable output and large-input fallback as unverified.

`ToolEnv` gains `git?: { run(args: string[]): Promise<string>; baseSha: string; headSha: string }`, built in `toolEnvForCheckout` from the checkout path, SHAs and `gitEnv` it already holds. Without it the tool is not offered. The hosted sandbox job has the same checkout, so it gets the tool with no extra credentials.

### `agent_instructions`

Input: `paths` (changed paths, max 20). Resolution runs on the base ref through `BlobReader`:

- `AGENTS.md`: the nearest file walking up from each path, plus the root file. `AGENTS.override.md` first in a directory.
- `CLAUDE.md` with `@` imports followed up to four hops, and `.claude/rules/**/*.md` whose `paths:` globs match.
- `GEMINI.md`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md` (`applyTo`), `.cursor/rules/*.mdc` (`globs`, `alwaysApply`).

Windsurf, Cline and Junie are left out of v1 and listed as follow-ups (their discovery rules are in the reference's verified-facts table). Output, per path: ordered blocks, each with `source`, the `rule` that made it apply, and its text capped at 8 KB per block and 32 KB total, with a truncation flag. Binary, missing and oversize files are skipped with a reason, not an error.

### `ci_results`

Input: none (head commit) or `ref`. Calls `check-runs` for the commit and, for each non-success run, its annotations. Returns runs with name, conclusion, summary (capped at 1 KB) and annotations (path, start line, level, message capped at 300 chars), 30 annotations in all, failures first, with a truncation flag. A run still in progress is listed as `pending`. No log fetching.

### `linked_work_item`

Input: none. Sources in order: GraphQL `closingIssuesReferences`, `Fixes #n` style references in the body, beads ids found in the title, body or branch name, and spec or plan paths in the body (read through `BlobReader`, at base first and at head when the file is missing at base, because a PR often adds its own spec). Only the first 16 KB of the body is scanned, at most 5 `Fixes #n` references are looked up and at most 5 spec paths are read. Returns for each item its source kind, title, body (capped at 6 KB), labels, and acceptance criteria parsed from a task list when present. Spec paths that could not be read are listed in `skipped` with a reason, `truncated` is set when a cap dropped something, and omitted closing issues and unreadable specs are reported separately. Comments are left out of v1. At most 3 items.

### `GithubPort`

```ts
interface GithubPort {
  checkRuns(ref: string): Promise<{ runs: CheckRunSummary[]; total: number }>;
  annotations(checkRunId: number): Promise<{ items: Annotation[]; full: boolean }>;
  closingIssues(): Promise<{ issues: IssueSummary[]; truncated: boolean; omitted: number }>;
  issue(ref: string): Promise<IssueSummary | undefined>;
}
```

`ToolEnv.github?: GithubPort`. Absent port means the two API tools are not offered (`offered()` already gates on readiness) rather than offered and failing. The local watch path builds the port from the installation Octokit it already holds. The hosted sandbox path gets it only after the orchestration bead for credentials (gm2e) lands, so hosted offers just `moved_code` and `agent_instructions` until then.

## Calls I made without asking Joe

- Four tools in one spec, three plan tasks: (1) `moved_code`, (2) `agent_instructions`, (3) `GithubPort` with `ci_results` and `linked_work_item`.
- `moved_code` is git commands from the context-building reference, not the diff model; it also covers renames and copies, so there is no separate `renames` tool.
- `difft` and the diff model's divergence classes are out of v1.
- Caps: 20 operations, 20 paths, 8 KB per instruction block, 32 KB total, 30 annotations, 3 work items.
- Windsurf, Cline, Junie instruction formats, ticket comments and external trackers deferred.
- Specs named in a PR body are read at base and fall back to head when missing at base. The PR author is trusted whenever tools are offered, and the text is still wrapped as untrusted.
- Instruction files read at base always, even when the PR edits them; the edited version is reviewed as a normal changed file.
- No change to `REVIEWER_TUNING`; the tools are offered under the existing tools flag.

## Verification

- Unit tests per tool with the existing fakes: `moved_code` against a real fixture repo built with git in a temp dir (file rename with edits, copy, a block moved between files, an indentation-only move, a body changed in transit, blame origin inside and outside the PR, truncation); `agent_instructions` against a fixture tree (nested AGENTS.md precedence, `@` import hops and cycle, `paths:` glob, missing file, oversize file, hostile text stays wrapped); `ci_results` and `linked_work_item` against a fake `GithubPort` (pending run, annotation cap, no linked issue, beads id, spec path).
- Evidence test: a finding citing each new tool verifies against the call ledger, and a citation of a call that did not happen is prefixed `unverified:`.
- Seed check: `replay --seeds --strategy a` with the tools on for REL-01 and REL-10 shows `moved_code` called on the move seeds and its blocks matching each seed's truth list. Detection is reported, no pass threshold, and the live cost run needs Joe's cost approval as in 0vwz.

## Cross-model review

Skipped for this spec: Codex was at its usage limit (resets 4:48 PM 2026-12-10) and the Gemini CLI has no auth configured. The self-adversarial pass changed the sentinel-color rule, the block pairing, and the safety paragraph under `moved_code`. Run `codex exec` on this spec when the limit resets if a second opinion is wanted before merge.

## Left to the builder

Glob matching library (reuse what `search` uses if it fits), the exact sentinel color values and the ANSI parser for `color-moved`, exact GraphQL query text, and the file layout inside `src/reviewer-tools/`.
