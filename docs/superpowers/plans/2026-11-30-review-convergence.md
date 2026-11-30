# Review convergence Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax.

**Goal:** Fewer bot review rounds and fewer tokens per review, without dropping real P0/P1 findings.

**Architecture:** Four small commits on one branch: a read-only baseline script, a config and skill-list change, bare-reply classification, and open-finding holding. Phase 3 (`review.singleAgent`) is out of scope and waits on measurement.

**Tech Stack:** TypeScript, vitest, zod, biome, pnpm, bun for scripts.

**Spec:** docs/superpowers/specs/2026-11-28-review-convergence-design.md

## Global Constraints

- Named exports only; relative imports end in `.js`; tabs; no inline, banner or commented-out code; docstrings on public exports only.
- TDD: write the test, watch it fail, then implement.
- P0 and P1 findings are never dropped by `minSeverity`; a bare reply never hides a P0 or P1 restatement.
- Resolved entries are never re-admitted to holding.
- `tier2Enabled` stays `true`; `security-auditor` keeps running.
- Gate before each commit: `pnpm typecheck && pnpm lint && pnpm test`.
- Work only in `.worktrees/review-convergence`.

## Review Focus

- A reply "fixed" then "actually, not fixed" must end `open`.
- A P1 restatement after a bare "Done." must post.
- A held finding must stay in the body and carry marker, and a following clean round must not approve.
- A PR with pending `comment-analyzer` coverage must reach approval once that skill is disabled.
- A missing anchor fingerprint must not be held.

### Task 1: Baseline script

**Files:**
- Create: `scripts/review-baseline.ts`, `src/baseline/classify.ts`, `src/baseline/classify.test.ts`

**Interfaces:**
- Produces: `classifyRepeats(comments: BaselineComment[]): { repeatShare: number }` where `BaselineComment = { bot: string; severity: "P0"|"P1"|"P2"|"P3"|"unknown"; round: number; title: string; body: string }`. A repeat is a comment from the same bot, in a later round, whose title+body token Jaccard against an earlier comment is at least 0.3.
- Script: `bun scripts/review-baseline.ts <owner/repo> [--limit 30]` prints per PR the rounds per bot, comments per round by severity, repeat share, and P0/P1 count. It reads only through `gh api`.

- [ ] Step 1: test `classifyRepeats` on a fixture of 3 rounds: one repeat, one new, one lookalike from a different bot that is not a repeat.
- [ ] Step 2: run `pnpm test src/baseline` and see it fail.
- [ ] Step 3: implement `classifyRepeats` and the script (bot logins `anthropicreviewbot[bot]`, `codexreviewbot[bot]`, `geminireviewbot[bot]`, matched with startsWith).
- [ ] Step 4: run it on this repo with `--limit 30`; save the output to `docs/review-experiments/baseline-before.txt`.
- [ ] Step 5: gate, commit `feat(baseline): read-only review round and repeat counter`.

### Task 2: Config and skill list

**Files:**
- Modify: `src/config/schema.ts` (add `review.disabledSkills: string[]`, default `[]`), `src/repo-config/merge.ts` (union into `disabledSkills`), `.ai-review.yaml`, generated config docs via `pnpm docs:config`
- Test: config tests, `src/repo-config/merge.test.ts`, `src/review.test.ts`

**Interfaces:**
- Consumes: existing `RepoOverrides.disabledSkills: ReadonlySet<string>`.
- Produces: deployment `review.disabledSkills`, unioned with the per-repo set; only names in `SKILL_NAMES` count.

- [ ] Step 1: tests: config accepts the key; merge unions deployment and repo sets and ignores unknown names; a review whose state has pending `comment-analyzer` coverage approves once it is disabled (model it on the existing pending Tier 2 test in `src/review.test.ts`).
- [ ] Step 2: see them fail.
- [ ] Step 3: implement the schema key and the merge union. In `.ai-review.yaml` set `disabledSkills: [type-design-analyzer, comment-analyzer, architect-review]` and `minSeverity: P2` under `review:`.
- [ ] Step 4: `pnpm docs:config`, `pnpm config:check`, gate, commit `feat(config): deployment disabledSkills and P2 floor`.

### Task 3: Bare-reply classification

**Files:**
- Modify: `src/ledger/disposition.ts`, `src/ledger/suppress.ts`, and `src/ledger/github.ts` only if status derivation needs it
- Test: `src/ledger/disposition.test.ts`, `src/ledger/suppress.test.ts`

**Interfaces:**
- Produces: `BARE_FIXED: RegExp` (a short reply of fixed, done, addressed or resolved, not negated); `ReplyDisposition` gains `bare?: boolean`, set when only a bare match produced `fixed`. The newest decider reply decides: a later reply matching a reopen pattern ("not fixed", "still broken", "still an issue") yields no `fixed`.

- [ ] Step 1: tests: "fixed", "Done." match as bare; "addressed in abc123d" matches as a commit-ref fix, not bare; "not fixed" and "fixed? no" do not match; "fixed" then "actually, this is not fixed" is not `fixed`; suppression: a bare-fixed entry suppresses a P2 restatement and lets a P1 one post.
- [ ] Step 2: see them fail.
- [ ] Step 3: implement, and carry `bare` through to the ledger entry so `suppress.ts` can apply the P0/P1 exception.
- [ ] Step 4: gate, commit `feat(ledger): treat a bare fixed reply as fixed below P1`.

### Task 4: Hold open findings

**Files:**
- Modify: `src/review.ts` (`holdableLedger` near line 1913, `withHeld` near 1929, the call near 3065)
- Test: `src/review.test.ts`, `src/ledger/suppress.test.ts`

**Interfaces:**
- Consumes: the fingerprint helpers in `src/ledger/fingerprint.ts` (entry's stored fingerprint against the current patch).
- Produces: `holdableLedger` also admits entries with status `open` whose fingerprint equals the current one; a null fingerprint or any other status is never admitted. `withHeld` appends a held finding that is missing from `prior`.

- [ ] Step 1: tests: open uncarried entry at an unchanged anchor is held; changed anchor posts; null fingerprint posts; resolved entry is not held; integration: a held finding stays in the body and carry marker, and the next clean round does not approve.
- [ ] Step 2: see them fail.
- [ ] Step 3: implement.
- [ ] Step 4: gate, rerun the baseline script into `docs/review-experiments/baseline-after.txt`, commit `feat(review): hold open restatements at an unchanged anchor`.
