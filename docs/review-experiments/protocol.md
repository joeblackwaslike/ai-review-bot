# Review experiments protocol

This protocol governs `ai-review replay --experiment`. Its design is in
`docs/superpowers/specs/2026-11-05-review-experiments-harness-design.md`. The plan that binds
a run is `docs/review-experiments/plan.json`. The file in the repository is a draft: it
carries `"draft": true`, and `run` and `score` refuse a draft.

Nothing is scored until a lock file is committed next to the plan file, named after it: `plan.lock`
for `plan.json`, `plan-chained.lock` for `plan-chained.json`. The lock holds the plan hash
(`planHash`, 16 hex characters of the canonical JSON). `run` and `score` exit 1 when the lock is
missing or the hash differs, and `plan` exits 1 when a lock exists and differs. Any change to
strategies, versions, fixtures, splits, budgets, metrics or thresholds is a new plan with a new
hash and its own results directory. The caps (`maxAnthropicUsd`, `maxOpenAiUsd`) apply per plan hash,
so a per-round plan and a chained plan can each spend up to them.

## Modes

A plan sets `mode`. A `per-round` plan reviews each recorded round independently, with the
suppression ledger built from the old bot's state at that time; a cell is one (strategy, fixture,
round, trial). Precision, recall, wrong or irrelevant findings, cost, latency and join rate are
scored this way, and the report says recycling and convergence are not measured.

A `chained` plan runs each (strategy, fixture, trial) as a chain: round i's ledger is built from the
strategy's own posted findings in rounds before i, not from the old bot's. Results are stored under
the same key as a per-round cell, with `round` set to the round index, so a chain is its rounds'
records under one plan hash. `plan` prints a chain count instead of a cell count, and `run` stops a
chain at its first failing, over-cap or unavailable round and lists the later rounds as missing.
Recycling and convergence are measured only in a chained plan. A chained report shows recycling,
convergence round and recall per strategy and provider, paired against `a` with a PR-level
bootstrap, and makes no go or no-go claim: precision, cost and latency are not scored, and there is
no verdict. Chains are not paired with per-round cells. A chained plan shares the per-round plan's seed, and so
its splits, so a chained run can never see test PRs that plain `score` has not been allowed to. It has
no final verdict: `score --final` on a chained plan exits 2 before reading cells or writing a marker.
Convergence is averaged over complete chains only, and the report line says so.

## Commands

- `ai-review replay --experiment plan [--plan-file <path>]` prints the cell count, the estimated
  spend per provider and the caps. It runs and writes nothing, and builds no model. It fetches each
  round's compare files through `gh` to size the diffs.
- `ai-review replay --experiment run` runs the grid in an order shuffled from the plan seed,
  stops at a provider's cap and prints one line per missing, over-cap or checkout-less cell
  (strategy, fixture, round, trial), so the list of cells to rerun is the output. Results are appended to
  `~/.ai-review/experiments/<plan-hash>/results.jsonl` (`AI_REVIEW_EXPERIMENTS_DIR` overrides).
- `ai-review replay --experiment score` scores tuning and validation cells. It never reads a
  test-split cell and prints no verdict.
- `ai-review replay --experiment score --final` scores the test split and nothing else. It refuses
  (exit 1, nothing written) when the test grid is partial or holds an over-budget cell, or, for a plan
  that is not directional, when a candidate has no seed-gate result; then it produces the
  report, and only then writes `final.marker`. A crash while scoring therefore does not consume the
  final; once the marker exists, a second `--final` for the same plan hash is refused. A marker that
  cannot be read is treated as scored, and a revised plan that shares test PRs with a scored plan, or
  finds an unreadable marker, is labeled exploratory.
- `ai-review replay --adjudicate-results [--plan-file <path>] [--max-anthropic <n>] [--max-openai <n>] [--plan]`
  reads the stored cells of a locked, non-draft plan (stale cells ignored) and gives a blind verdict to
  every distinct finding a strategy posted that no labelled claim covers, cached per fixture snapshot
  like `--adjudicate`. The caps are totals across all fixtures, not per fixture. A non-plan run prints
  the per-fixture verdict breakdown for non-test fixtures and a single `verdicts recorded, details
  hidden until score --final` line for each test-split fixture. The last line reports the total
  Anthropic calls (all fixtures); once a test fixture ran, it withholds the OpenAI and deferred
  figures. `--plan` builds no judge and prints, for non-test fixtures, the distinct candidates,
  cached, candidates to judge and calls allowed; for test-split fixtures it prints only the candidate
  count and the Anthropic calls allowed.
  The verdict cache files, and `--adjudicate <id>`, print cached verdicts regardless of split, so a
  test-split fixture with saved traces would be visible there. Do not run `--adjudicate` on a
  test-split fixture before `score --final`.

`run` exits 0 only when the grid is complete, 3 when it is partial (a provider cap, a per-cell cap, a
round without a checkout), and 1 when a cell failed. A cell whose strategy threw is charged at its
estimate against that provider's cap, since a thrown run reports no usage. Caps stop one provider
at a time, so an exhausted Anthropic cap does not stop OpenAI test cells. The default plan path is
`docs/review-experiments/plan.json` in the repository, whatever `--fixtures` says.

Exit codes: 2 for flag misuse (any other mode flag combined with `--experiment`, `--final` outside
`score`), 1 for a missing or unreadable plan, a lock mismatch, a draft plan, a second final, or
failed cells.

## Splits

The plan schema rejects any fixture whose split differs from this rule, so a hand-edited split fails
validation. A fixture's split comes from `sha256(seed + owner/repo#pull)`: the first 32 bits as a fraction of
2^32, below one third is tuning, below two thirds validation, the rest test. Both providers' fixtures
of one PR share a split. Fixture ids are `owner/repo#pull@provider`.

## Fixture selection rule

Written before recording more PRs, and fixed without looking at outcomes. PRs come from
repositories Joe owns, spread across languages and operation types. Labels come from the existing
auto-label pass plus adjudication. The minimum for a verdict is 30 PRs, 10 per split, from at least
5 repositories. Below that every report is labeled directional and prints no go or no-go.

## Strategies and spend matching

`a` is the production pipeline. `a0` is a single reviewer repeated until its spend matches `a`'s
cost for the same round in the same grid run, within a tolerance of plus or minus 10%
(`a0Tolerance`). `a` always runs before `a0` for a round. Cost is computed from recorded tokens at
list price, with cache reads priced as cache reads.

`f0` is the first candidate-F slice: one reviewer prompt with a distilled runbook digest
(`skills/f0-runbook-reviewer.md`) followed by `a0`'s general "What to look for" list. Like `a0`, it repeats
the same single reviewer until its spend matches `a` within `a0Tolerance`, through the shared loop in
`src/replay/strategies/spend-matched.ts`, so `a` runs before it and a plan with `f0` must contain `a`. It is
scored against baseline `a`, so `a0` and `f0` meet only indirectly, and the two prompts are the only
difference between them. Its version changes whenever the digest or the loop changes, so re-pin it in both
plan files. It builds its message with its own ref so it does not read `a`'s prompt cache.

The first pilots, before spend matching, showed what a single `f0` call gives: 0.7 findings per cell against
3.7 for `a`, which came from call count and not from the prompt (restoring the general list moved recall from
0.005 to 0.031). Those cells were judged at `f0`'s own single-pass cost and are not comparable to this mode.

`f1` is the second candidate-F slice. It replaces `f0`'s digest with the full matching runbook entries. A triage call runs once per cell on the classifier role's model (Haiku at low effort by default) and sees the diff, the diff-shape table in `skills/f1-triage.md` and the id and name of every operation entry. It answers with at most four operation ids, and ids that match no entry are dropped. The reviewer prompt, `skills/f1-runbook-reviewer.md`, is `a0`'s general list plus the selected entries, each cut to its heading and its "What not to spend review on", "Checklist" and "Red flags" sections. An entry's skip clause is binding, and a check that needs information outside the diff is skipped and never reported as a question. If triage fails or selects nothing, the review runs on the general list alone. A failed triage call records `triage:failed` and a genuine empty selection, or one whose ids match no entry, records `triage:none`; a failed call that returned usage still books its cost. Like `f0`, it runs after `a` through the shared spend-matching loop, and a plan with `f1` must contain `a`. Triage runs once and every repeat reuses its selection. The triage call's usage counts toward the cell's spend and the per-cell cap, so achieved spend is honest and the review calls fill what triage leaves. The selection is recorded as one `toolCalls` entry named `triage:` followed by the chosen ids, with its wall time and cost, so adjudication can check what was selected. The estimate counts only the diff and omits the triage call and the injected entries, so plan estimates run low. A cell whose triage failed records `triage:failed`, is still scored, and should be counted when reading results. Its version hashes both skill files, the six entry files, the tier maps and the loop, so editing an entry makes stored cells stale and the version must be re-pinned in both plan files.

The stop rule was fixed before the pilot run and compares `f1` against `f0` at equal spend on the pilot, adjudicated and Anthropic only.

- Proceed to the validation split if `f1` recall is at least 3 points above `f0` and precision is not lower by more than 3 points. Full runbooks then help, and the validation split with its 17 PRs is the first run that can separate them.
- Stop injecting runbooks if `f1` is within 3 points of `f0` on both, or below. If `f0` and `f1` both stay level with `a`, the runbooks add nothing at this spend, and the next candidate should change something else, such as scanners or diff splitting.
- The pilot has 14 PRs and carries no verdict. These rules only decide what to spend next.

Tuning the entries or the triage prompt after seeing pilot results and re-running on the same fixtures is not allowed. A change means a new version, and conclusions come from the validation split.

### F1 results so far

All runs are Anthropic only, adjudicated by Anthropic judges with no OpenAI check, so most verdicts are single-family. Every run is directional. The test split is still closed.

| Run | PRs | `a` | `f0` | `f1` |
|---|---|---|---|---|
| Pilot, per-round: precision / recall | 14 | 0.485 / 0.225 | 0.604 / 0.046 | 0.676 / 0.180 |
| Validation, per-round: precision / recall | 17 | 0.512 / 0.083 | 0.574 / 0.035 | 0.695 / 0.114 |
| Chained, rounds to converge | 31 | 2.35 | n/a | 1.90 |

- Both per-round runs pass the stop rule: `f1` recall is at least 3 points above `f0` and its precision is higher. Full runbooks beat the digest, so runbook injection stays.
- `f1` against `a` on validation is precision +0.128 [-0.015, 0.262] and recall +3.1 points at the same median cost. The interval includes zero.
- Chained, `f1` converges 0.45 rounds sooner than `a` (paired interval [-0.84, -0.13]) at similar recall (0.207 against 0.226). Convergence is the first round with no posted findings, so a quieter strategy converges sooner. Read it together with recall.
- Chained recycling reads 0.000 for both strategies. Do not take that as "neither recycles". The chained runner gives each round a ledger built from the strategy's own earlier posted findings, and the recorded production runs also show almost no recycling (the snapshot counts 3 of 34 on one fixture and 0 elsewhere), so this harness does not reproduce the repeats seen in long review threads. Fixtures hold 1 to 5 recorded rounds, so reviews that run for 10 or more rounds are not covered. Testing repeats of dismissed or fixed findings needs a harness that replays the real bot's event aggregation and diff trimming (bead ai-review-bot-9nv).
- `f0` is a noisy comparator. Its pilot recall moved from 0.263 to 0.046 on identical code and the same PRs.

## Metrics

Computed per PR, then aggregated by macro mean over PRs:

- Precision: real posted findings over judged posted findings. A finding is judged by the label of
  the claim it restates, else by a cached adjudication verdict. The scorer reads the cache and never
  calls a judge.
- Recall: labelled real claims found, over labelled real claims plus audit-added defects.
- Wrong or irrelevant findings, with a separate count for findings about code that only moved.
- Cost per PR from recorded usage; median wall latency per round; the share of rounds inside the
  plan's `hostedFitSeconds` (210 in the draft).
- Join rate: distinct candidates (by path, line and title) across a strategy's stored cells that
  `joinsClaim` joins to any labelled claim, reported as `joined/candidates` with the matcher
  version, per strategy and provider. It uses the same matcher and constants as `replay`.

Unadjudicated labels, `unclear` or `unresolved` verdicts and missing verdicts leave the numerator and
denominator. Their counts, and the count of `single-family` verdicts, print next to every precision
and recall figure.

## Thresholds

- Precision: the paired PR-level bootstrap interval (95%, 10000 resamples, seeded) for the difference
  to the baseline lies wholly above zero, and recall has not dropped by more than 5 points.
- Cost: median cost per PR is no more than the baseline's, or higher while precision and recall both
  clear their bars.
- Hosted: at least 90% of rounds finish inside 210 seconds, otherwise the strategy is local-only.
- Seeds: a gate. Missing more than one of the five originals, or any finding on a clean control, is
  a no-go. The gate is run with `replay --seeds --strategy <name> --gate-plan <plan-hash>`, which writes the result into that file (the plan hash must be 16 lowercase hex characters, else exit 2) (a run stopped by the
  cost cap writes nothing). `score --final` on a plan that is not directional refuses (exit 1) before writing the one-shot marker unless every candidate
  strategy has a result in `<experiments dir>/<plan-hash>/seed-gates.json`, shaped
  `{"<strategy>": {"pass", "originalsMissed", "cleanFindings", "reasons"}}`. The marker is written
  only after the report is produced. Without `--gate-plan` the run only prints the gate.
- OpenAI is rationed. Fixtures for OpenAI run only on the test split, and the plan carries a separate
  `maxOpenAiUsd`. An Anthropic result that clears its bars but has no OpenAI confirmation reads
  "Anthropic-only, unconfirmed on OpenAI" and carries no go or no-go.

## Known gaps

- Paired comparisons score both strategies on the `(round, trial)` cells they share within each PR.
  The report prints the number of shared cells and the PRs with no shared cell (left out), plus the
  PRs left out of the precision interval for having no judged finding.
- A cell that failed is not stored, so its reserved cost counts against the cap in that run only; a
  resumed run does not see it.
- Cache temperature is recorded as unknown.
