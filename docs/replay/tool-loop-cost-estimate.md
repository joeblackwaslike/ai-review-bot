# Tool loop live gate: cost estimate

Written 2026-11-30. Nothing here was run live. The numbers are an estimate from recorded fixtures, the S4 spike and `~/.ai-review/pricing.json`, so the range is a plan for approval.

## What the live run is

The gate in [tool-loop-gate.md](tool-loop-gate.md): 46 corpus fixtures, two arms (the diff-only baseline `a` and `tool-loop`), the harness default of the last 2 rounds per fixture. That is 92 rounds per arm, 184 in total (counted from the fixtures: every one of the 46 has at least 2 rounds).

Agents per round: 9 (the S4 spike and `TIER1_SKILLS`). The `tool-loop` estimate uses 9 agents and counts the skill prompts. Strategy `a` still estimates with 5 agents and diff tokens only (`AGENTS_PER_REVIEW` in `src/replay/strategies/a.ts`), so its cap is about 1.8 times too low as a guard. It was left as is so existing runs do not change.

## Inputs

| Input | Value | Source |
|---|---|---|
| Price | $2 per million input tokens, $10 per million output tokens | `anthropic/claude-sonnet-5-5` and `openai/gpt-6-sol` in `~/.ai-review/pricing.json`. The 12 OpenAI fixtures are priced the same as Sonnet 5.5; the real router may pick another tier. |
| Baseline input per agent | 3.2k low, 6.3k typical, 10.5k high | The 20 fixture rounds that carry a saved `trace.usage` (min, mean, max of prompt tokens per agent; those traces hold 5 agents each). |
| Baseline output per agent | 0.2k low, 1k typical, 2k high | Traces average about 0.2k; 2k is `EXPECTED_COMPLETION_TOKENS`. |
| Tool arm steps per agent | 2 low, 3 typical, 5 high | S4: agents took 1 to 5 steps (`MAX_STEPS` is 12). |
| Tool result size per step | 1k low, 2.5k typical, 5k high tokens | Assumption. S4 stubbed the tools, so there is no measured size. |
| Tool arm output | 150 to 300 tokens per tool call plus the final answer | Assumption. |

Each step resends the earlier steps' tool results, so tool-arm input per agent is `steps * P + result * steps * (steps - 1) / 2`. Prompt caching is ignored, which makes this an upper bound on input cost.

## Result

| Case | Baseline arm | Tool arm | Total |
|---|---|---|---|
| Low | $7 | $16 | about $23 |
| Typical | $19 | $57 | about $76 |
| High | $34 | $196 | about $230 |

A ceiling case (12 steps on every agent, 5k tokens per result, 10.5k prompt) would put the tool arm near $800 and the total near $830. S4 did not see agents use every step.

The `--max-cost` cap counts differently per strategy. For `tool-loop` the live tier adds up the actual cost of each finished round from its recorded token usage, priced with `src/pricing.ts`, and stops before the next round once that total plus the next round's estimate would pass the cap, or once the total has reached it. If a round's usage cannot be priced (unpriced model) the run stops after that round instead of guessing. A failed or partial arm must be re-run before scoring, and `--gate` refuses runs over different fixture sets. A round already running is never cut short, so the overshoot is at most one round (about $0.07 typical, $0.24 high). For `a` the total is the sum of estimates, which is low by about 1.8 times, so give it a cap near 1.8 times the number you want to spend. If approved: `--max-cost 60` for the baseline arm (expected spend about $19 typical, $34 high) and `--max-cost 250` for the tool arm.

## Wall time

S4 measured about 180s per round for 9 agents at concurrency 4. At 92 rounds that is about 4.6 hours for the tool arm (the harness runs rounds one at a time), plus about 1 hour for the baseline. The live tier gives `tool-loop` a 660s wall limit per round (the 600s agent deadline plus 60s) and every other strategy the old 210s (`ROUND_WALL_MS` in `src/replay/live.ts`). Each saved round records whether the round signal had fired by its end, and `--gate` prints the number of such rounds per arm and warns when the tool arm has any, because a cut-off arm partly runs diff-only.

## Repository cost

A fixture holds the PR diff and comments, not a repository, so the tool arm needs one. `needsCheckout` makes `withCheckout` (`src/replay/checkout.ts`) clone each repository once, bare, into `~/.ai-review/checkouts/<owner>/<repo>.git` (URL from `gh repo view`), fetch the base and head SHAs when missing, and add a detached worktree at the head for each round. A second worktree at the base is built on the first base-side tool call and removed after the round. Nothing in a checkout is executed.

The corpus covers 5 repositories. GitHub reports these sizes (`gh api repos/<repo> --jq .size`, 2026-11-30):

| Repository | Fixtures | Size |
|---|---|---|
| joeblackwaslike/agent-skills | 6 | 43.8 MB |
| joeblackwaslike/ai-review-bot | 21 | 13.0 MB |
| joeblackwaslike/ai-listings | 11 | 4.7 MB |
| joeblackwaslike/stealth-browser | 6 | 0.3 MB |
| joeblackwaslike/ai-review-bot-demo | 2 | 0.03 MB |

That is about 62 MB of history to clone once. Clone time was not measured. Each round then adds a worktree checkout and possibly a fetch by SHA. GitHub normally serves a commit by SHA, but this was not tested for every closed PR head in the corpus. A fixture whose head cannot be fetched is skipped and reported as `checkout unavailable`.
