# Review convergence and token cost

## Intent

A PR should reach approval in a few review rounds, and a review should not cost the tokens of 5 to 9 agents per reviewer. Today long PRs run for 10 to 22 bot reviews, mostly on Low-severity nits and on findings the bot already raised. This design cuts both with small production changes, ordered by how directly the evidence supports them.

## What we know

Measured, from real PRs (a heuristic classifier over 200 PRs, three long threads read in full):

- ai-review-bot #72, #67 and ai-listings #53 ran 22, 19 and 21 bot reviews. They are from August. The November PRs checked (#135 to #152) have 1 or 2 bot reviews, except #110 with 14.
- Low-severity non-repeat comments are 134 of 300 on #72, 72 of 121 on #67 and 30 of 77 on #53. Almost all come from the Claude reviewer.
- Findings come back while their thread is open. The argv-exposure finding appeared in 15 of 22 rounds on #72, some after an author reply of "Fixed".
- Both bots re-reviewed an unchanged commit and returned different lists.

Read from the code:

- Three reviewers are enabled (claude, codex, gemini). Each runs 5 Tier 1 agents plus up to 4 Tier 2 agents, so a review can start up to 27 agents.
- Settled and carried findings are suppressed after merge (`src/ledger/suppress.ts`). An open finding that is not "carried" posts again.
- Reply classification (`src/ledger/disposition.ts`) recognizes `deferred`, `rejected`, `fixed` (needs a commit reference) and `acknowledged`. A bare "Fixed" matches none, so the entry stays `open` and the finding returns.
- `review.minSeverity` defaults to P3, which drops nothing. No Low cap and no round cap exist.

Measured in the replay harness, with a caveat: the replay strategy `a` is the audit pass, not the production path, so it has no ledger, no prior-review context and one reviewer. Against it, a single reviewer with full runbooks (`f1`) had higher precision (0.695 against 0.512 on 17 validation PRs, interval includes zero) and converged 0.45 rounds sooner in chained mode (interval excludes zero). That says `f1` is a good single-reviewer candidate. It says nothing yet about the live bot.

Not known: whether 17-round threads still occur after the code changes since August, and how much each reviewer costs per round in tokens. Phase 0 measures both.

## Goals

- Fewer bot reviews per PR and fewer tokens per review.
- No finding that blocks a merge for a real P0 or P1 issue gets dropped.

## Non-goals

- No change to the replay harness, no use of the test split, no OpenAI spend.
- No new reviewer, scanner or diff splitting. Those wait for evidence that recall is the problem.

## Approaches

1. Replace the fan-out with `f1` now. Largest saving, but the only evidence is against a stand-in for production, and it does not touch repeats or nits. Not first.
2. Targeted production changes, measured on real threads. Each change is small, reversible and ties to a number above. Chosen.
3. Both in sequence. Phase 3 below is this: single-reviewer mode comes after phases 1 and 2 are measured.

## Design

Phase 0, baseline. Add a script under `scripts/` that, for a list of PRs, prints rounds per bot, comments per round by severity, repeat share (title and body similarity against earlier comments of the same bot) and agent count. Run it on the last 30 merged PRs. Re-run it after each phase. The script is a read-only `gh` reader.

Phase 1, config. Two lines in `.ai-review.yaml`.

- `tier2Enabled: false` removes up to 4 agents per reviewer. `architect-review`, one of the four, is advisory only.
- `review.minSeverity: P2` drops P3 findings. P0 and P1 are never dropped by this key.

Phase 2, repeats.

- Widen reply classification so a bare "fixed", "done" or "addressed" reply marks the entry `fixed`. The pattern is anchored to short replies, so "this is not fixed" does not match.
- Include open entries in `holdableLedger` whether or not they are carried, unless the code at the entry's anchor changed since it was raised (compare line fingerprints with `src/ledger/fingerprint.ts`). A held entry posts no new comment, as `suppressOpenRestatements` already does for carried ones. A finding that blocks the verdict where the held entry does not stays.

Phase 3, single reviewer, only if phases 1 and 2 leave the token cost too high. Add `review.singleAgent`. When true, each reviewer runs one agent with the `f1` runbook prompt in place of the fan-out. The test-split confirmation of `f1` runs before this phase ships and is the one place OpenAI quota is used.

Each phase is a separate commit on one branch and goes through `/self-review` and a PR. Phases ship in order, and a phase that does not move its number in the Phase 0 script is reverted.

## Tests

Tests are written first. Phase 2 gets unit tests for the reply patterns (match "fixed", "Done.", "addressed in abc123", no match on "not fixed" or "fixed? no") and for suppression (open uncarried entry held when the anchor is unchanged, posted when the anchor changed, verdict-blocking finding kept). Phase 1 gets a config-load test. Phase 0's script gets a fixture-based test of its classifier.

## Risks

- `minSeverity: P2` hides P3 findings that a reader values. One-line revert. The Phase 0 script shows how many were dropped.
- Holding open findings could hide a real regression at the same location. The anchor-change check and the verdict-blocking exception cover the common cases. A finding that moves to different code is treated as new.
- The August evidence may not describe today. Phase 0 checks before any code change ships.

## Calls I made

- Phase 0 first, so we know whether the problem persists before changing behavior.
- P2 as the floor, not P1, because P2 findings include real bugs.
- Disabling Tier 2 as the first token saving, because it is one line and reversible.
- `f1` stays a Phase 3 candidate and does not replace the fan-out now.
