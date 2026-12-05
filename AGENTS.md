# ai-review-bot

A GitHub App deployment on Vercel (TypeScript) that runs one review bot per reviewer entry in `.ai-review.yaml`. Claude (Anthropic), Codex (OpenAI) and Gemini (Google) are enabled. Each bot runs five Tier 1 review agents, plus conditional Tier 2 agents, in parallel and posts one merged review. A local `ai-review` CLI runs the same pipeline offline. To add a reviewer, see `docs/adding-a-reviewer.md`.

## Commands

```bash
pnpm install
pnpm typecheck    # tsc --noEmit
pnpm lint         # biome check; `pnpm lint -- --write` auto-fixes
pnpm test         # vitest run
pnpm dev          # vercel dev, local server on :3000
```

Typecheck, lint and test must all pass before a commit and before a PR. `pnpm config:check` and `pnpm docs:config` run through Bun (version in `.bun-version`), so install Bun first. `pnpm docs:config` regenerates `docs/configuration.md`, and CI fails when that file is stale.

## How a review runs

1. A GitHub webhook hits `api/github/reviewer/[id].ts` (the shared handler is `src/webhook-handler.ts`). Unknown id returns 404, and a reviewer that is disabled or missing a secret returns 503. The legacy `/webhook` (id `claude`) and `/webhook-openai` (id `codex`) wrappers still exist.
2. `pull_request` events publish a QStash message that calls `/api/github/review-run`; `issue_comment` commands run directly. If QStash is not configured the handler reviews inline, so a review is never dropped.
3. `runScheduledReview()` skips the run when the PR head has moved past the SHA in the message (`superseded`), then `maybeSubmitReview()` runs the agents in `src/review.ts` (`runAgent()`), merges them (`mergeReviews()`), and posts one review.

Detail for each stage is in `docs/architecture/review-pipeline.md`. Module map: `docs/architecture/key-files.md`.

## Rules that are easy to break

- **Review state lives only on GitHub.** `deriveBaseline()` (`src/baseline.ts`) rebuilds the baseline from the bot's own latest review markers and the ledger on every run. KV holds the per-commit duplicate-run claim, feedback and carrier writes, and caches (repo overrides, prices). It holds no review state, so do not add a second store of it.
- **Coalescing is the head-SHA check, not `deduplicationId`.** `deduplicationId` only dedups GitHub webhook redeliveries and cannot cancel a scheduled QStash message. It must not contain colons.
- **`PUBLIC_URL` must be the stable prod origin.** QStash signs the destination URL into the JWT, so the publish URL and the verify URL must match byte for byte (`src/scheduler.ts`).
- **`src/auth.ts` is CLI-only.** Never import it from a webhook path.
- **Repo checkouts follow [docs/architecture/repo-materialization-caching-and-dependencies.md](docs/architecture/repo-materialization-caching-and-dependencies.md).** Anything that needs a repository on disk (fetch, merge-base, worktrees, installs, ripgrep, Serena) uses its cache-once, update-per-PR design, on Vercel Sandbox or local `watch`. Do not clone or fetch another way. The one exception is `src/replay/checkout.ts`, which clones into `~/.ai-review/checkouts` for the local `replay --live --allow-checkout` tier, which is dev tooling and runs neither in the Vercel Sandbox nor under `watch`. Do not read repo files through the GitHub contents or tarball APIs.
- **Structured output goes through `generateObject`.** `ModelReviewSchema` (zod, `src/review.ts`) is the single source of truth for `ModelReview`, and the AI SDK sends it as native structured output (`output_config.format`) on Claude 5.5. Never force a tool call instead: Opus and Sonnet 5.5 return a 400 on forced `tool_choice`, and `@ai-sdk/anthropic` before 3.0.135 fell back to exactly that for 5.5 model IDs it did not recognize.
- **Prompt caching depends on call order.** In `runAgent()` the first block of each agent's user message is the shared PR metadata and diff, marked `cacheControl: { type: "ephemeral" }` (Anthropic), and the per-skill text follows. The first agent runs alone (`serialFirst`) so its cache write is readable by the rest, which then run up to `AGENT_CONCURRENCY` at a time.
- **Advisory skills never block.** Findings from `code-review-and-quality.md` and `architect-review.md` are capped to P2 and render under "Quality and architecture notes" (`src/advisory.ts`).
- **These four reviewer tuning switches are off by default.** `REVIEWER_TUNING` in `src/reviewer-tuning.ts` gates `diffModel`, `adaptiveLimits`, `dropRetractions` and `toolLoop`. Check the switch before assuming a feature runs in production.
- **Migrations before switches.** `ADAPTIVE_LIMIT` discards need migration `0004_tired_sage.sql` applied before both `IMPROVE_ENABLED` and `REVIEWER_TUNING.adaptiveLimits` are on. `0005_reviewer_expand.sql` adds the `reviewer` column to `finding_catalog`, `finding_discards`, `qc_scores` and `raw_feedback`, so apply it before `IMPROVE_ENABLED` is on.

## Conventions

- TypeScript ESM (`"type": "module"`): imports use `.js` extensions even for `.ts` source. Named exports only, no default exports.
- Vitest, with test files colocated as `src/*.test.ts`. Do not mock the real skill files; `./prompt.js` is mocked wholesale in `review.test.ts` and the mock exports `buildUserMessage` and `buildAgentSystemPrompt`.
- Biome for lint and format. Conventional commits (`feat:`, `fix:`, `refactor:`).
- Shared test fixtures (`buildModelReview`, `buildGenerateObjectResponse`) are in `src/testing.ts`.

## Adding or replacing a skill

Each skill file in `skills/` is loaded by `buildAgentSystemPrompt(skillPath, ...)` in `src/prompt.ts`, with frontmatter stripped. The skill list and triggers are in `docs/architecture/review-skills.md`.

- **Tier 1:** add or update the `.md` file, add its path to `TIER1_SKILL_FILES` in `src/skill-names.ts` (`TIER1_SKILLS` in `src/review.ts` is derived from it), update the roster assertion in `src/skill-names.test.ts`, run `pnpm test`. No other test changes are needed unless the output schema changes.
- **Tier 2:** add the `.md` file, add its path to `TIER2_SKILL_FILES` in `src/skill-names.ts`, add a `shouldRunXxx(ctx) → string | null` detector in `src/tier2.ts`, register it in `TIER2_DETECTORS`, add tests in `src/tier2.test.ts`.

## Configuration

Behavior settings live in `.ai-review.yaml`; the schema is `src/config/schema.ts` and `pnpm config:check` validates it. An env var overrides a YAML leaf when named `AI_REVIEW_` plus the path in upper snake case with `__` between segments (`review.delaySeconds` is `AI_REVIEW_REVIEW__DELAY_SECONDS`); `version` and everything under `models` have no env var. An unknown `AI_REVIEW_*` variable is a hard error. Old names such as `REVIEW_DELAY_SECONDS` still work as deprecated aliases and log a warning. Secrets and the full variable groups (Edge Config, KV, QStash, improvement corpus) are in `docs/architecture/environment-variables.md` and `.env.example`.

## Local CLI

`ai-review` subcommands: `review`, `audit`, `ready`, `gate`, `watch --pr <n>` (re-reviews an open PR on head-SHA change) and `replay` (offline accuracy measurement). Flags and behavior are in `docs/architecture/local-cli.md`. The `watch`, `review`, `audit` and `gate` commands append one JSON line per agent outcome to `~/.ai-review/logs/agents.jsonl`, or to `AI_REVIEW_LOG_FILE`.

## Production

- Vercel project `ai-review-bot` (team `joe-blacks-projects`). The production origin is `https://claude-review-bot.vercel.app`, the only public, auth-free origin; `PUBLIC_URL` and both GitHub App webhooks (Claude and Codex) point there.
- The mismatch with the project name is on purpose. The project was renamed to `ai-review-bot` long ago, but `ai-review-bot.vercel.app` belongs to another team and `.vercel.app` subdomains are globally unique, so it cannot be claimed (it returns `DEPLOYMENT_NOT_FOUND`). The team-scoped aliases such as `ai-review-bot-joe-blacks-projects.vercel.app` return 401 under Deployment Protection and cannot serve webhooks. Do not point anything at either one. Changing the domain means repointing `PUBLIC_URL` and every GitHub App webhook URL together.
- The internal bots post as `anthropicreviewbot[bot]` and `codexreviewbot[bot]`. Match them with `startswith`; a bare-name filter never matches.

## Further reading

| Topic | File |
| --- | --- |
| Request flow, merge layer, ledger, diff model, discards | `docs/architecture/review-pipeline.md` |
| Module map | `docs/architecture/key-files.md` |
| Skills and Tier 2 triggers | `docs/architecture/review-skills.md` |
| CLI flags | `docs/architecture/local-cli.md` |
| Environment variable groups | `docs/architecture/environment-variables.md` |
| Checkouts, caching, dependency installs, runner image | `docs/architecture/repo-materialization-caching-and-dependencies.md` |
| Known issues and past incidents | `docs/known-issues.md`, `docs/post-mortem-*.md` |
