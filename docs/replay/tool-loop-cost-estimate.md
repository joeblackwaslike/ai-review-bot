# Tool loop live gate: cost estimate

Written 2026-11-30. Nothing here was run live. The numbers are an estimate from recorded fixtures, the S4 spike and `~/.ai-review/pricing.json`, so the range is a plan for approval. Corrected on 2026-12-01: the first version used 9 agents per round instead of 5.

## What the live run is

The gate in [tool-loop-gate.md](tool-loop-gate.md): 46 corpus fixtures, two arms (the diff-only baseline `a` and `tool-loop`), the harness default of the last 2 rounds per fixture. That is 92 rounds per arm, 184 in total (counted from the fixtures: every one of the 46 has at least 2 rounds).

Agents per round: 5. Replay runs the 5 `TIER1_SKILLS` (exported from `src/review.ts`, a re-export of `TIER1_SKILL_FILES` in `src/skill-names.ts`) once per round. It hands `runAuditPass` (`src/audit.ts`) a single file, the diff, and `batchFiles` never splits one file, so every round is one batch: 5 agents times 1 batch. A production review can run up to 9 agents (the 5 tier 1 skills plus tier 2 detectors, the S4 spike's top case); replay runs only the tier 1 skills. `TOOL_LOOP_AGENTS_PER_ROUND` in `src/replay/strategies/tool-loop.ts` is that number, and the `tool-loop` estimate uses it and counts the skill prompts. Strategy `a` also uses 5 agents (`AGENTS_PER_REVIEW` in `src/replay/strategies/a.ts`) and counts diff tokens only.

## Inputs

| Input | Value | Source |
|---|---|---|
| Price | $2 per million input tokens, $10 per million output tokens | `anthropic/claude-sonnet-5-5` and `openai/gpt-6-sol` in `~/.ai-review/pricing.json`. The 12 OpenAI fixtures are priced the same as Sonnet 5.5; the real router may pick another tier. |
| Baseline input per agent | 3.2k low, 6.3k typical, 10.5k high | The 20 fixture rounds that carry a saved `trace.usage` (min, mean, max of prompt tokens per agent; those traces hold 5 agents each). |
| Baseline output per agent | 0.2k low, 1k typical, 2k high | Traces average about 0.2k; 2k is `EXPECTED_COMPLETION_TOKENS`. |
| Tool arm steps per agent | 2 low, 3 typical, 5 high | S4: agents took 1 to 5 steps (`MAX_STEPS` is 12). |
| Tool result size per step | 1k low, 2.5k typical, 5k high tokens | Assumption. S4 stubbed the tools, so there is no measured size. |
| Tool arm output | 150 to 300 tokens per tool call plus the final answer | Assumption. |

Each step resends the earlier steps' tool results, so tool-arm input per agent is `steps * P + result * steps * (steps - 1) / 2`, where `P` is the baseline input per agent. The last step is the final answer, so a tool arm agent makes `steps - 1` tool calls: tool-arm output per agent is `(steps - 1) * per-call tokens + final answer`, with per-call tokens 150 low, 225 typical and 300 high. Prompt caching is ignored, which makes this an upper bound on input cost. The tool arm figures assume one tool call per non-final step. Parallel calls in one step are not modeled, so every figure here is an approximation. Check it against the first paired round's `agent_run` table (`calls` against `steps`) before raising any cap.

The arithmetic, per agent at $2 and $10 per million tokens, then times 5 agents and 92 rounds (460 agents per arm):

| Case | Baseline per agent | Tool input and output tokens | Tool per agent | Baseline arm | Tool arm |
|---|---|---|---|---|---|
| Low | 3,200 in x $2/M + 200 out x $10/M = $0.0084 | 2 x 3,200 + 1,000 x 1 = 7,400 in; 1 x 150 + 200 = 350 out | $0.0148 + $0.0035 = $0.0183 | $0.0084 x 460 = $3.86 | $0.0183 x 460 = $8.42 |
| Typical | 6,300 in + 1,000 out = $0.0226 | 3 x 6,300 + 2,500 x 3 = 26,400 in; 2 x 225 + 1,000 = 1,450 out | $0.0528 + $0.0145 = $0.0673 | $0.0226 x 460 = $10.40 | $0.0673 x 460 = $30.96 |
| High | 10,500 in + 2,000 out = $0.0410 | 5 x 10,500 + 5,000 x 10 = 102,500 in; 4 x 300 + 2,000 = 3,200 out | $0.2050 + $0.0320 = $0.2370 | $0.0410 x 460 = $18.86 | $0.2370 x 460 = $109.02 |

## Result

| Case | Baseline arm | Tool arm | Total |
|---|---|---|---|
| Low | $3.86 | $8.42 | about $12 |
| Typical | $10.40 | $30.96 | about $41 |
| High | $18.86 | $109.02 | about $128 |

Per round (5 agents): the baseline costs $0.042 low, $0.113 typical and $0.205 high. The tool arm costs $0.09 low, $0.34 typical and $1.19 high.

A ceiling case (12 steps on every agent, 5k tokens per result, 10.5k prompt, 11 calls of 300 tokens) is 12 x 10,500 + 5,000 x 66 = 456,000 input and 5,300 output tokens, $0.965 per agent, $443.90 for the tool arm and about $463 in total. S4 did not see agents use every step.

The cost this doc and the live tier count is `computeCost` from `src/models.ts`: input, cached input and output tokens. It excludes cache writes, so the real bill can be a little higher than the actual cost the run prints.

The `--max-cost` cap counts differently per strategy. For `tool-loop` the live tier adds up the actual cost of each finished round from its recorded token usage, priced with `src/pricing.ts`, and stops before the next round once that total plus the next round's estimate would pass the cap, or once the total has reached it. A round whose usage cannot be priced (unpriced model, or no usage reported at all) stops the run after that round instead of guessing. A failed or partial arm must be re-run before scoring, and `--gate` refuses incomplete runs. A round already running is never cut short, and the replay code does not pass the remaining budget into the agent loop. A round is only started when the spend so far plus its estimate fits under the cap, so the overshoot is at most the amount by which the round's actual cost exceeds its estimate. The estimate per round is 5 agents x (4 x the prompt tokens x $2/M + 2,000 output tokens x $10/M per agent): $0.35 at typical size and $0.52 at high size. The fixed 4x prompt multiplier matches the typical case only: the typical table row implies about 4.2x (26,400 over 6,300 input tokens) and the high row about 9.8x (102,500 over 10,500). Actual tool arm rounds cost $0.34 typical and $1.19 high, so the per-round shortfall is about $0 at typical size and about $0.67 at high size ($1.19 minus $0.52). Against `--max-cost 140` the high case spends about $109, which is under the cap, so the cap is not the limit there. The overshoot bound is the single round in flight: a round is only started when the spend so far plus its estimate fits, so the cap can be exceeded by at most one round's excess over its estimate, about $0.67 at high size and more in the ceiling case (about $0.97 per agent, $4.83 per round, against a $0.52 estimate).

For `a` the total is the sum of estimates, not actual cost. The estimate per agent is the diff tokens x $2/M plus 2,000 output tokens x $10/M. Taking diff tokens as the trace prompt tokens minus the mean skill prompt (46,392 characters over 5 skills, about 2.3k tokens), that is $0.0218 low, $0.0280 typical and $0.0364 high per agent, against actual $0.0084, $0.0226 and $0.0410. Summed over 460 agents the estimates are $10.01, $12.86 and $16.73. So the estimate is about right: above the actual cost at low and typical size, 11 percent below at high size. Strategy `a` does not need a cap padded for a low estimate.

These caps are a suggestion for the owner to approve, not final. If approved: `--max-cost 25` for the baseline arm (summed estimates $10 to $17, expected actual spend about $10 typical and $19 high) and `--max-cost 140` for the tool arm (expected spend about $31 typical and $109 high).

## Wall time

S4 measured about 180s per round for 9 agents at concurrency 4, which is 3 waves of agents. Replay runs 5 agents, 2 waves, so a round should take about 120s (derived, not measured). At 92 rounds that is about 3.1 hours for the tool arm (the harness runs rounds one at a time), plus about 1 hour for the baseline. The live tier gives `tool-loop` a 660s wall limit per round (the 600s agent deadline plus 60s) and every other strategy the old 210s (`ROUND_WALL_MS` in `src/replay/live.ts`). Each saved round records whether the round signal had fired by its end, and `--gate` prints the number of such rounds per arm and warns when the tool arm has any, because a cut-off arm partly runs diff-only.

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
