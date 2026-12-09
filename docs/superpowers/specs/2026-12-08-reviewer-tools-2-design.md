# Reviewer tools 2: moved code, agent instructions, CI results, linked work item

Bead: ai-review-bot-t0c.45 (this spec, in the sprint epic ai-review-bot-q2e6). Builds on [2026-11-28-reviewer-tools-design.md](2026-11-28-reviewer-tools-design.md), which shipped the five lookup tools (`read_file`, `search`, `symbols_overview`, `find_symbol`, `find_references`) and deferred these. Design reference: [reviewer-tools.md](../../review-ontology/reviewer-tools.md).

## Intent

An engineer reviewing a PR asks four things before commenting on a line that the five lookup tools cannot answer: was this code moved or is it new, what rules does the repo set for these paths, what do CI and the ticket say. Today the reviewer guesses all four. Findings on a moved function re-review old code as new (the failure in `00-origin.md`), a review can't check the repo's own AGENTS.md or CLAUDE.md unless the PR edits it, and a finding about a failing test or a missed requirement has nothing behind it.

## Goals

- `moved_code`: the reviewer can ask which blocks the PR moved, copied or renamed, with source and destination ranges and what differs. It reads the diff model already built per review, so it adds no git work.
- `agent_instructions`: for a path, the instruction blocks that apply from the base branch, in precedence order, with source.
- `ci_results`: check runs for the head commit with conclusion, summary and annotations (file, line, message).
- `linked_work_item`: the issue or spec the PR says it implements, with title, body and acceptance criteria.
- A tool that cites a lookup follows the existing evidence rule: the finding's `evidence` names the call, and the call ledger verifies it.

## Non-goals

- `job_log`, `ci_artifact`, `blame`, `file_history`, `function_history`, scanners, `structural_diff`, `renames` (the diff model already reports renames inside `moved_code`). Each is its own spec.
- External trackers (Jira, Linear). Sources are GitHub closing references, beads ids found in the PR text, and spec files the body links. More sources arrive through customization (t0c.47).
- Choosing the review architecture. That stays with t0c.46. These are tools; which agent calls them is not decided here.
- Turning `REVIEWER_TUNING.diffModel` on. The yu6 seed comparison (2026-12-07) did not show the notes helping. `moved_code` is a query tool and does not depend on that switch.

## Anti-goals

- Tool output treated as instructions. Instruction files, ticket text and CI messages are untrusted data and go through `wrapUntrusted`. Instruction text that tries to steer the reviewer is returned as data and never obeyed.
- A PR that edits AGENTS.md reviewing itself against its own new rules.
- A tool that makes a review fail or time out. Every new tool returns a bounded result or an explicit `unavailable` result, never throws into the loop.

## Constraints

- Tools live in `src/reviewer-tools/`. Adding one touches four places in `tool-set.ts`: the `SCHEMAS` entry, the `runners` entry, the `define(...)` entry and `offered()`. `evidence.ts` picks up the name from `TOOL_NAMES`.
- Per-session call budget (12) and per-call timeout (30 s) stay as they are. New tools count against the same budget.
- File reads go through `BlobReader`, never the contents API (spec of 2026-11-28, anti-goal).
- The tool layer has no GitHub client today. `ToolEnv` is git-backed and the job layer (`sandbox-job/main.ts`) holds no Octokit.

## Approaches considered

1. **All four through one new `GithubPort` on `ToolEnv`.** One seam, but it forces `moved_code` and `agent_instructions`, which need no API, to wait on a token being plumbed into the sandbox job.
2. **Split by what each needs (recommended).** `moved_code` reads the diff model and `agent_instructions` reads base blobs, so they ship with no new plumbing. `ci_results` and `linked_work_item` share a small `GithubPort` added in a later task. The sandbox job gets API access only for these two and only through the port.
3. **Run a pre-pass instead of tools.** Triage detects operations and code fetches everything into the shared prompt. Rejected for this spec: process-design.md leaves that choice to t0c.46, and tools work under either outcome.

Chosen: 2.

## Design

### `moved_code`

Input: none, or an optional `path` filter. Returns the diff model's operations of type `relocation`, `copy` and `rename`: for each, source and destination spans (file, side, lines), whether the body is exact, the divergence classes (comment-only, rename, signature, receiver, code), and `shape.sourceNew` for copies. Capped at 20 operations, ordered by `reviewWeight` descending, with a truncation flag and the omitted count. Operations the model's independent checker rejected are not returned.

The model reaches the tool through a new optional `diffModel` field on `ToolEnv`, set from the model `review.ts` already builds in `prepareDiffInput`. The model is built whether or not the prompt switch is on, so the tool works with the switch off. When the build failed or timed out, the tool returns `unavailable: diff model not built`.

### `agent_instructions`

Input: `paths` (changed paths, max 20). Resolution runs on the base ref through `BlobReader`:

- `AGENTS.md`: the nearest file walking up from each path, plus the root file. `AGENTS.override.md` first in a directory.
- `CLAUDE.md` with `@` imports followed up to four hops, and `.claude/rules/**/*.md` whose `paths:` globs match.
- `GEMINI.md`, `.github/copilot-instructions.md`, `.github/instructions/*.instructions.md` (`applyTo`), `.cursor/rules/*.mdc` (`globs`, `alwaysApply`).

Windsurf, Cline and Junie are left out of v1 and listed as follow-ups (their discovery rules are in the reference's verified-facts table). Output, per path: ordered blocks, each with `source`, the `rule` that made it apply, and its text capped at 8 KB per block and 32 KB total, with a truncation flag. Binary, missing and oversize files are skipped with a reason, not an error.

### `ci_results`

Input: none (head commit) or `ref`. Calls `check-runs` for the commit and, for each non-success run, its annotations. Returns runs with name, conclusion, summary (capped at 1 KB) and annotations (path, start line, level, message capped at 300 chars), 30 annotations in all, failures first, with a truncation flag. A run still in progress is listed as `pending`. No log fetching.

### `linked_work_item`

Input: none. Sources in order: GraphQL `closingIssuesReferences`, `Fixes #n` style references in the body, beads ids found in the title, body or branch name, and spec or plan paths in the body that exist at base (read through `BlobReader`). Returns for each item its source kind, title, body (capped at 6 KB), labels, and acceptance criteria parsed from a task list when present. Comments are left out of v1. At most 3 items.

### `GithubPort`

```ts
interface GithubPort {
  checkRuns(ref: string): Promise<CheckRunSummary[]>;
  annotations(checkRunId: number): Promise<Annotation[]>;
  closingIssues(): Promise<IssueSummary[]>;
  issue(ref: string): Promise<IssueSummary | undefined>;
}
```

`ToolEnv.github?: GithubPort`. Absent port means the two API tools are not offered (`offered()` already gates on readiness) rather than offered and failing. The local watch path builds the port from the installation Octokit it already holds. The hosted sandbox path gets it only after the orchestration bead for credentials (gm2e) lands, so hosted offers just `moved_code` and `agent_instructions` until then.

## Calls I made without asking Joe

- Four tools in one spec, three plan tasks: (1) `moved_code`, (2) `agent_instructions`, (3) `GithubPort` with `ci_results` and `linked_work_item`.
- `moved_code` also covers renames and copies; no separate `renames` tool.
- Caps: 20 operations, 20 paths, 8 KB per instruction block, 32 KB total, 30 annotations, 3 work items.
- Windsurf, Cline, Junie instruction formats, ticket comments and external trackers deferred.
- Instruction files read at base always, even when the PR edits them; the edited version is reviewed as a normal changed file.
- No change to `REVIEWER_TUNING`; the tools are offered under the existing tools flag.

## Verification

- Unit tests per tool with the existing fakes: `moved_code` against a diff model built from a fixture patch (move, copy, rename, checker-rejected claim, truncation); `agent_instructions` against a fixture tree (nested AGENTS.md precedence, `@` import hops and cycle, `paths:` glob, missing file, oversize file, hostile text stays wrapped); `ci_results` and `linked_work_item` against a fake `GithubPort` (pending run, annotation cap, no linked issue, beads id, spec path).
- Evidence test: a finding citing each new tool verifies against the call ledger, and a citation of a call that did not happen is prefixed `unverified:`.
- Seed check: `replay --seeds --strategy a` with the tools on for REL-01 and REL-10 shows `moved_code` called on the move seeds. Detection is reported, no pass threshold, and the live cost run needs Joe's cost approval as in 0vwz.

## Left to the builder

Glob matching library (reuse what `search` uses if it fits), exact GraphQL query text, and the file layout inside `src/reviewer-tools/`.
