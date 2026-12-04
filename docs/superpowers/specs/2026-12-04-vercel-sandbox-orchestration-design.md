# Hosted reviewer tools: Vercel Sandbox orchestration

Status: draft for approval. Beads: `ai-review-bot-q8gu` (orchestration), `gm2e` (credential injection, findings validation), `t0c.23` (timing spike, done), `t5ef` (runner image, merged in #170).

This spec adds the hosted half of reviewer tools. The architecture doc, [repo-materialization-caching-and-dependencies.md](../../architecture/repo-materialization-caching-and-dependencies.md), stays the design of record for the sandbox model (§2a), the two interface layers (§2c), trust and credentials (§9) and observability (§15). This document decides what that doc leaves open, fixes the TypeScript shape, and cuts the work into reviewable pieces.

## Why

`ai-review watch` already gives review agents file and search tools over a checkout of the PR (#168, #169). The hosted bot, a Vercel Function, has no checkout, so it never opens tools. Hosted reviews are the product, so tools have to work there.

## What was measured

All numbers are from real sandboxes on the Pro plan (bead `t0c.23`): create 0.3s, first command 0.1s, blobless clone 0.6s, stop and snapshot 2.2 to 2.6s, resume 0.7s, create from the runner image 1.2s, Serena start plus first call about 4s on a Python and a TypeScript repo. That is fast enough for the warm persistent sandbox the architecture doc describes, with no extra caching.

## Goals

- A trusted PR review on the hosted bot runs its agent loop inside a Vercel Sandbox that holds the PR checkout, so tool calls are local and fast.
- The sandbox never holds a credential: GitHub read access and model API keys are injected at the network boundary, and the sandbox cannot post to GitHub.
- The orchestrator outside the sandbox validates everything the sandbox returns before anything is posted.
- Any sandbox failure falls back to the diff-only review that ships today. A review is never lost to the sandbox path.

## Non-goals

- Replacing the diff-only path. It stays for untrusted PRs until the untrusted slice lands, and as the fallback after.
- Vercel Workflows. See the first decision below.
- Moving non-search bots into a sandbox (architecture doc §12).

## Anti-goals

- A sandbox holding a GitHub write token, or any token that outlives the job by more than the policy refresh window.
- A compromised sandbox choosing the review event (`APPROVE`, `REQUEST_CHANGES`), picking paths outside the PR, or posting arbitrary markdown.
- A flag-on state where `read_file` can return a committed `.env` to a model. The sensitive-path denylist (bead `0vwz`) lands before the flag is enabled anywhere.

## Decisions

Decisions 1 to 6 are my calls. Each is reversible and listed here so they can be overruled at approval.

1. **The orchestrator runs inside the existing `review-run` function, with QStash for durability. Not Vercel Workflows.** The Workflow SDK compiles `"use workflow"` directives with a Nitro or Next build step, and the docs list no setup for plain `api/` functions. Adopting it would restructure the hosted deployment, and the docs say nothing about cancelling a running step. The repo already has QStash and Upstash Redis, and the architecture doc already keeps all run state in Redis. A run is one function invocation (800s limit, review budget about 600s). If the function dies, QStash retries the message, the handler finds `run:<RUN_ID>` in Redis and resumes polling the same sandbox command. The `Backend` interface is the seam, so a Workflows driver can replace the loop later.
2. **TypeScript.** The architecture doc sketches the interfaces in Python. They carry over unchanged in shape.
3. **One feature flag.** The sandbox path runs when `REVIEWER_TUNING.toolLoop` is on and `RUNNER_IMAGE` is set. No second flag.
4. **The job code reaches the sandbox as one bundle.** `src/sandbox-job/main.ts` is bundled to a single `job.mjs` at release time and uploaded to `$ROOT/bin/job-<hash>.mjs` when a job starts, skipped when the file already exists. The image holds tools, not bot code, so bot releases don't need an image rebuild.
5. **The orchestrator derives the review event.** The job returns findings and comments. The orchestrator computes `event` from validated findings with the same rule `buildReview` uses, and never reads it from the job output.
6. **The reaper is a delayed QStash message** to `/api/github/sandbox-reaper`, scheduled when a job ends and guarded by the Redis `SET NX` key from the architecture doc.

## Design

### Request path

1. The webhook enqueues a QStash message as today. `runScheduledReview` refetches the PR and checks that `head.sha` has not moved.
2. If the sandbox path applies (flag on, author trusted, repo has a known installation), `runSandboxReview` takes over. Otherwise the existing `maybeSubmitReview` runs unchanged.
3. `runSandboxReview` builds a `RunInput` (architecture doc §2c.1, with `merge_base` resolved from the compare API), then runs `acquire_slot`, `start_job`, a poll loop, `collect`, validation, posting, and `release_slot` in a `finally`.
4. If any step before posting throws, the handler logs `sandbox_fallback {reason}` and runs the diff-only `maybeSubmitReview`.

### Backend interface (orchestrator layer)

`SandboxBackend` implements the `Backend` protocol from architecture doc §2c.1: `acquireSlot`, `startJob`, `pollJob`, `collect`, `cancelJob`, `releaseSlot`. Plain serializable records in and out (`RunInput`, `SlotRecord`, `JobRecord`, `JobStatus`). Every method is idempotent per `run_id`, because a QStash retry re-enters the handler.

State lives in Redis exactly as the architecture doc defines: `sbx:<sandbox>` (state, `session_id`, `session_started_at`, `token_minted_at`, `last_job_end`), `jobs:<sandbox>` (sorted set of `RUN_ID` to heartbeat), `lock:sbx:<sandbox>` (2-minute TTL, fencing token), `run:<RUN_ID>` (slot, command id, status), `reaper:<sandbox>`. All sandbox operations go through a pinned session handle so a stale step can't wake a stopped sandbox.

A thin `SandboxClient` wraps `@vercel/sandbox` (create, `get({resume})`, `currentSession`, `runCommand`, `writeFiles`, `readFile`, `stop`, `update`, `extendTimeout`). Tests use an in-memory fake with the same surface. The SDK is imported only in this file.

### Job layer (inside the sandbox)

`job.mjs` reads `$JOBDIR/input.json`, builds a `CacheContext` rooted at the sandbox filesystem, and reuses the existing job-layer code (`ensureCache`, `fetchPr`, `resolveMergeBase`, `leaseWorktree`, `updateWorktree`, `toolEnvForCheckout`, all in `src/materialize/`). It then runs the review (agents and tools) through `buildReview` with `openTools` bound to that checkout, and writes `findings.json` and `status.json` to `$JOBDIR`, which sits outside the worktree so the PR cannot pre-plant either file. It never posts anything: it has no write credential.

Differences from the watch path: git credentials come from the network policy, not the credential socket; the job runs with no Redis access, so adaptive limits use defaults unless the orchestrator puts a snapshot in `input.json`.

`start_job` launches the job detached under `timeout --kill-after=30s <budget>` in its own process group (architecture doc §2a). `poll_job` reads `status.json`, renews the lease, bumps the heartbeat and extends the session timeout once a minute.

### Credentials and network policy (bead `gm2e`)

The sandbox is created with a network policy that allows only: `github.com` and `api.github.com`, the selected model provider's host, and the package hosts the dependency phase needs (architecture doc §9 phases). The policy injects `Authorization` for GitHub (a read-only installation token scoped to the one repo, `contents: read` and `metadata: read`, reusing `mintRepoToken`) and the provider key header (`x-api-key`, `Authorization: Bearer` or `x-goog-api-key`, to be confirmed against the installed SDKs). The job process receives placeholder values so SDKs start. The orchestrator refreshes the policy when the token is older than 45 minutes.

The biggest open risk is whether header injection works for every client the job uses (Node `fetch`, git over HTTPS, the Anthropic and OpenAI SDKs) when TLS is intercepted. Architecture doc §4 lists it as a Verify item. A spike answers it before items 4 and 5 start, and if it fails, the credential design changes.

### Validation (orchestrator layer)

`collect` returns bytes. The validator parses them with a zod schema and enforces: total size cap; at most N comments; every `path` is in the PR's file list (fetched by the orchestrator, not the job); lines map to RIGHT-side lines of the diff at `head_sha` (re-checked, since the PR can move); bodies pass the existing sanitizers; the `event` field is ignored (decision 5). Anything that fails validation is dropped and counted in `sandbox_findings_rejected`. A file that fails the schema as a whole triggers the diff-only fallback.

### Posting

`maybeSubmitReview` mixes building and posting. The first slice splits it into `buildDecision` and `submitReviewDecision(args, decision)`. The sandbox path calls `submitReviewDecision` with the validated decision, so rate-limit comments, check runs, stale-thread resolution, feedback persistence and claim release behave the same on both paths. `ReviewDecision` carries `Map` and `Set` fields, so it gets a JSON codec with a zod schema.

### Untrusted runs

Last slice. Per architecture doc §2a: a non-persistent sandbox created from the repo's latest snapshot, a Redis counting semaphore (`sem:untrusted`), discarded in `release_slot`. Tools stay closed for untrusted authors until this slice and the isolation work in bead `ii90` both land.

### Observability

The §15 events, emitted as structured logs from the orchestrator: `sandbox_acquire`, `job_start`, `job_poll`, `job_end`, `sandbox_fallback`, `sandbox_findings_rejected`, `sandbox_reaped`. Each carries `run_id`, `sandbox`, durations.

## Approaches considered

- **Full in-sandbox job (chosen).** Costs a job protocol, credential injection and validation. Keeps secrets and write access out of the VM and keeps tool calls local.
- **Agent loop in the Function, each tool call a sandbox command.** Rejected. Every tool call is a network round trip, and the Function still holds the loop and the model keys, so the sandbox protects less.
- **Workflows as the runner.** See decision 1.

## Work breakdown

Each item is one PR, under about 400 hand-written lines, through `/self-review` and `/pr-loop`.

0. Spike: header injection and TLS per client (gates items 4 and 5). Sensitive-path denylist (`0vwz`), gating the flag.
1. Split `maybeSubmitReview` into build and submit, plus the `ReviewDecision` codec.
2. `src/sandbox-job/`: bundle, input and status protocol, `findings.json` schema and the validator.
3. `SandboxClient`, the in-memory fake, `SandboxBackend` and the Redis state machine with the reaper endpoint.
4. Network policy: token and model-key injection, refresh.
5. `runSandboxReview` wired into `review-run`, flag, fallback, events. A guarded end-to-end script (`pnpm sandbox:e2e`) that runs a real review on a real sandbox and costs about a cent per run.
6. Untrusted path and semaphore.

## Testing

Unit tests run against the fake `SandboxClient`. State machine tests cover admission, retry-after-crash (re-entering with an existing `run:<RUN_ID>`), session rotation, and reaper races. The validator gets a corpus of hostile `findings.json` files. The end-to-end script is the only test that touches Vercel, and it is excluded from CI by default.

## Left to the builder

File layout under `src/sandbox-job/` and `src/sandbox/`; poll interval (start at 5s); comment cap; the exact policy syntax from the SDK types; Redis key TTLs not already in the architecture doc.
