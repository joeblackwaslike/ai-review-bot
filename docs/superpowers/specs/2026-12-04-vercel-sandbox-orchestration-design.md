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

Decisions 1 to 11 are my calls. Each is reversible and listed here so they can be overruled at approval.

1. **The orchestrator runs inside the existing `review-run` function, with QStash for durability. Not Vercel Workflows.** The Workflow SDK compiles `"use workflow"` directives with a Nitro or Next build step, and the docs list no setup for plain `api/` functions. Adopting it would restructure the hosted deployment, and the docs say nothing about cancelling a running step. The repo already has QStash and Upstash Redis, and the architecture doc already keeps all run state in Redis. A run is one function invocation (800s limit, review budget about 600s). If the function dies, QStash retries the message, the handler finds `run:<RUN_ID>` in Redis and resumes polling the same sandbox command. The `Backend` interface is the seam, so a Workflows driver can replace the loop later.
2. **TypeScript.** The architecture doc sketches the interfaces in Python. They carry over unchanged in shape.
3. **One feature flag.** The sandbox path runs when `REVIEWER_TUNING.toolLoop` is on and `RUNNER_IMAGE` is set. No second flag.
4. **The job code reaches the sandbox as one bundle.** `src/sandbox-job/main.ts` is bundled to a single `job.mjs` at release time and uploaded to `$ROOT/bin/job-<hash>.mjs` when a job starts, skipped when the file already exists. The image holds tools, not bot code, so bot releases don't need an image rebuild.
5. **Sandbox reviews post as `COMMENT` only.** The job's output is untrusted, and the approval guard depends on facts the sandbox cannot attest (agents succeeded, coverage complete, no pending skills). An empty or fabricated findings list must not be able to produce `APPROVE` or `REQUEST_CHANGES`. This is architecture doc §9. Raising the event for sandbox output needs trusted verification and is a later change.
6. **The reaper is a scheduled sweeper, not a per-job message.** A cron hits `/api/github/sandbox-reaper` every 5 minutes. It scans `sbx:*`, and stops any sandbox that has no live job and has been idle past the threshold (10 minutes). Idle shutdown can be up to 5 minutes late. In return there is no message to lose, no generation guard and no crash window, because a missed sweep is repaired by the next one. Vercel Cron or a QStash schedule, builder's choice.
7. **The job returns findings only. The orchestrator renders everything else.** The wire format carries findings (path, line, severity, text, agent) and agent run facts. Review body, thread resolutions, provenance and metadata markers are rebuilt outside the sandbox from trusted inputs. The job never sees a GitHub API client.
8. **The orchestrator fetches the trusted GitHub inputs and passes them in `input.json`:** PR metadata, file list, diff, prior reviews and the findings ledger. The job's only GitHub access is `git` over HTTPS with a `contents: read` token. This replaces running `buildReview` unchanged in the sandbox: it reads reviews and writes a check run, which the job can do neither.
9. **Sandbox runs do not resolve threads, and do not run when a bot blocking review stands.** Thread resolution depends on triage and revalidation model calls that need the full ledger flow, and the findings-only format cannot supply them. Sandbox runs resolve nothing, and never infer a resolution from a missing finding; the next diff-only or watch pass resolves stale threads. Because sandbox output can only be `COMMENT`, a PR where the bot's own latest review is `REQUEST_CHANGES` is routed to the diff-only path, which can clear it.
10. **Sandbox policy is the union of the active jobs' needs.** Model-provider hosts and key headers are recomputed from the set of live jobs on every acquire, release and refresh, and provider access is removed when the last job that needed it ends. A persistent sandbox never keeps a provider key past its job.
11. **No model gateway in this work.** Header injection plus removal at job end bounds the key's lifetime to the job. A compromised job can still spend against the provider during its own run. That residual risk is accepted here and tracked with bead `ii90`.

## Design

### Request path

1. The webhook generates a `run_id` (ULID) and enqueues a QStash message that carries it, along with the authenticated event sender. The same `run_id` rides every retry and every fallback handoff. `runScheduledReview` first looks for an existing `run:<RUN_ID>` and recovers it (step 7), then refetches the PR and checks that `head.sha` has not moved.
2. If the sandbox path applies (flag on, repo has a known installation, no standing bot blocking review, and every trust predicate in architecture doc §9 holds: sender has write permission, same-repository head, non-bot author and sender), `runSandboxReview` takes over. Missing sender evidence selects the diff-only path. Otherwise the existing `maybeSubmitReview` runs unchanged.
3. `runSandboxReview` builds a `RunInput` (architecture doc §2c.1, with `merge_base` resolved from the compare API), then runs `acquire_slot`, `start_job`, a poll loop, `collect`, validation, posting, and `release_slot` in a `finally`.
4. If a step before the `posting` state throws, the handler cancels the job, confirms it has stopped, logs `sandbox_fallback {reason}` and runs the diff-only review. Once `run:<RUN_ID>` reaches `posting` there is no fallback (see Posting).
5. **Deadlines.** The function has 800s and `FINISH_RESERVE_MS` of 60s. The sandbox job budget is 420s and the orchestrator reserves 300s for a diff-only fallback (my call, tune with measurements). If a failure arrives with less than the diff-only need remaining, the handler enqueues a separate QStash message flagged diff-only instead of running it inline, after confirming the job is cancelled. The queued message carries an explicit `mode: "sandbox" | "diff-only"` (default `sandbox`), and `runScheduledReview` dispatches on it before sandbox admission, so a diff-only handoff can never re-enter the sandbox. The handoff message has its own dedupe id (`<run_id>:fallback`) so QStash does not suppress it against the original, and the handoff is recorded in `run:<RUN_ID>` before publishing so the fallback worker resumes the same logical run.
6. **Claim.** The existing `review-claim` entry becomes `{run_id, owner_started_at}` and is renewed on every poll. A retry carrying the same `run_id` resumes that run. Another run's claim is respected, and release is owner-checked. A resumed run that outlives the original TTL renews it before it lapses.
7. **Invocation lease and stale runs.** Each invocation takes an exclusive lease on `run:<RUN_ID>` (atomic, owner-checked renewal, fenced state transitions) and keeps it through polling, rendering, posting and cleanup. A second delivery for the same run waits and retries later instead of resuming. If the head has moved when a retry arrives, the retry still runs recovery: it cancels the job, runs `release_slot` and policy cleanup, and posts nothing.

### Backend interface (orchestrator layer)

`SandboxBackend` implements the `Backend` protocol from architecture doc §2c.1: `acquireSlot`, `startJob`, `pollJob`, `collect`, `cancelJob`, `releaseSlot`. Plain serializable records in and out (`RunInput`, `SlotRecord`, `JobRecord`, `JobStatus`). Every method is idempotent per `run_id`, because a QStash retry re-enters the handler. Idempotency covers each gap between an external call and its Redis write:

- **Sandbox create.** The sandbox name is deterministic per repo and the call is get-or-create, so a crash after creation and before the slot record re-finds it.
- **Job launch.** Input preparation is separate from launch: `input.json` is written under `$ROOT/jobs/<run_id>/` first. The launched wrapper takes `flock` on `$JOBDIR/lock` and writes its pid file by atomic rename before doing anything else, so a duplicate launch exits at once. A retry adopts the job if the pid file names a live process, and relaunches only when the pid file is absent and the lock is free.
- **Heartbeat expiry means uncertain, not dead.** Before a slot is declared idle or a job entry deleted, the orchestrator checks command liveness inside the sandbox. A sandbox with a live command is never rotated or reaped.

State lives in Redis. The architecture doc defines `sbx:<sandbox>`, `jobs:<sandbox>`, `lock:sbx:<sandbox>` and `run:<RUN_ID>`; this design keeps the first three and departs from the rest. `sbx:<sandbox>` is a JSON string, not a hash, because `KvClient` has no hash operations. The slot and job record moves to `run-slot:<RUN_ID>`, because `run:<RUN_ID>` already belongs to the `RunStore` (posting state, lease) with its own schema. `sbx-index` is new, because `KvClient` has no key scan. `sweepfail:<sandbox>` holds the sweeper's consecutive-failure count outside the lock. The keys: `sbx:<sandbox>` (state, `session_id`, `session_started_at`, `token_minted_at`, `last_job_end`, `last_maintenance`), `jobs:<sandbox>` (sorted set of `RUN_ID` to heartbeat), `lock:sbx:<sandbox>` (2-minute TTL, fencing token), `run-slot:<RUN_ID>` (slot record, job record, last session extension), `run-released:<RUN_ID>` (release tombstone, a separate key so a read-modify-write of the slot record can never erase it), `sbx-index` (sorted set of sandbox names the sweeper walks), `reaper:<sandbox>`, `sem:untrusted` (sorted set of untrusted `RUN_ID` holders scored by permit expiry in ms; a throwaway sandbox is named `ub-<RUN_ID>`). `run:<RUN_ID>` belongs to the `RunStore` (posting state, lease). All sandbox operations go through a pinned session handle so a stale step can't wake a stopped sandbox.

A thin `SandboxClient` wraps `@vercel/sandbox` (create, `get({resume})`, `currentSession`, `runCommand`, `writeFiles`, `readFile`, `stop`, `update`, `extendTimeout`). Tests use an in-memory fake with the same surface. The SDK is imported only in this file.

### Job layer (inside the sandbox)

`job.mjs` reads `$JOBDIR/input.json`, builds a `CacheContext` rooted at the sandbox filesystem, and reuses the existing job-layer code (`ensureCache`, `fetchPr`, `resolveMergeBase`, `leaseWorktree`, `updateWorktree`, `toolEnvForCheckout`, all in `src/materialize/`). It then runs only the agent stage of the review with `openTools` bound to that checkout, taking PR metadata, files, diff, prior reviews and ledger from `input.json` (decision 8), and writes `findings.json` and `status.json` to `$JOBDIR`, which sits outside the worktree so the PR cannot pre-plant either file. It has no GitHub API client and no write credential.

This needs `buildReview` split at the seam between running agents and rendering a decision (the first work item, below). The split point is the builder's to find by reading `buildReviewInner`; the requirement is that the agent stage has no GitHub or Redis dependency.

Differences from the watch path: git credentials come from the network policy, not the credential socket; the job runs with no Redis access, so adaptive limits use defaults unless the orchestrator puts a snapshot in `input.json`.

`start_job` launches the job detached under `timeout --kill-after=30s <budget>` in its own process group (architecture doc §2a). `poll_job` reads `status.json`, renews the lease, bumps the heartbeat and extends the session timeout once a minute.

### Credentials and network policy (bead `gm2e`)

The sandbox is created with a network policy that allows only: `github.com` and `api.github.com`, the selected model provider's host, and the package hosts the dependency phase needs (architecture doc §9 phases). The policy is the union across live jobs (decision 10). It injects `Authorization` for GitHub (a read-only installation token scoped to the one repo, `contents: read` and `metadata: read`, used for git only, reusing `mintRepoToken`) and the provider key header (`x-api-key`, `Authorization: Bearer` or `x-goog-api-key`, to be confirmed against the installed SDKs). The job process receives placeholder values so SDKs start. The orchestrator refreshes the policy when the token is older than 45 minutes.

The biggest open risk is whether header injection works for every client the job uses (Node `fetch`, git over HTTPS, the Anthropic and OpenAI SDKs) when TLS is intercepted. Architecture doc §4 lists it as a Verify item. A spike answers it before items 4 and 5 start, and if it fails, the credential design changes.

### Validation (orchestrator layer)

`collect` returns bytes. The validator parses them with a zod schema for the findings-only wire format (decision 7) and enforces: total size cap; at most N findings; every `path` is in the PR's file list (fetched by the orchestrator, not the job); lines map to RIGHT-side lines of the diff at `head_sha` (re-checked, since the PR can move). Every string that reaches GitHub (titles, bodies, summaries) goes through one external-boundary text sanitizer: it strips reserved review markers and metadata, mentions, images, HTML and non-allowlisted links, and caps length. The existing inline-range sanitizer repairs line ranges only and does not count. Bot metadata is rendered outside the sandbox. Findings that fail validation are dropped and counted in `sandbox_findings_rejected`. If every finding is rejected, or the file fails the schema as a whole, the run is treated as failed and falls back. A run is never reported clean because validation emptied it.

### Posting

`maybeSubmitReview` mixes building and posting. The first slice splits it into an agent stage (`runReviewAgents`), a render stage that builds the `ReviewDecision` from findings plus trusted inputs, and `submitReviewDecision(args, decision)`. The sandbox path runs the agent stage in the job, then renders and submits outside it, so rate-limit comments, check runs, feedback persistence and claim release behave the same on both paths. No `ReviewDecision` crosses the sandbox boundary, so no codec is needed.

Posting is a durable state machine in `run:<RUN_ID>`. Before entering `posting` the orchestrator persists the exact sanitized submission (review payload, comments, check-run payload, metadata, run marker in the body). A retry submits those stored bytes and never re-renders against a changed ledger or config. A retry that finds `posting` treats it as ambiguous, exactly like `posting_unknown`, because a crash can land between GitHub accepting the POST and the state write. GitHub has no idempotency key for creating a review, so no timeout can prove a slow POST will not complete later, and the design bounds that risk instead of removing it. The create-review call has a hard 30s client timeout, and an ambiguous result (timeout, connection reset, 5xx) records `posting_unknown` with an absolute lookup deadline 10 minutes out. From then on the run only looks, for the review carrying the marker on this head SHA, every 15s. The lookup does not need to fit in one invocation: when the invocation's budget runs low, the handler persists the deadline and republishes its QStash message with a delay, and the next invocation continues until the deadline. If a marked review exists the run records `posted`. Only if the deadline passes with none does it post the stored payload once, so the residual risk is a POST completing more than 10 minutes late. After every successful POST, and once more 15 minutes later, the orchestrator lists reviews carrying the run marker and emits a `duplicate_review` event for follow-up if it finds more than one; it never posts again because of what it finds. A lost POST response therefore does not cause a second review within the 10-minute window, and fallback is never chosen while the posting outcome is unknown. The sandbox path and the diff-only fallback post under the same claim.

### Untrusted runs

Last slice. Per architecture doc §2a: a non-persistent sandbox created from the repo's latest snapshot, a Redis counting semaphore (`sem:untrusted`), discarded in `release_slot`. Tools stay closed for untrusted authors until this slice and the isolation work in bead `ii90` both land.

### Reaper

A cron sweeper (decision 6) is the only reaper. Each sweep reads `sbx:*`, checks command liveness inside any sandbox whose heartbeats look stale (decision under Backend interface), and stops a sandbox only when it has no live job and `last_job_end` is older than the idle threshold. The sweeper takes `lock:sbx:<sandbox>`, then re-reads `jobs:<sandbox>` and `last_job_end` under the lock before stopping, and `acquire_slot` takes the same lock, so a job admitted after the idle check is never stopped mid-run.

### Observability

The §15 events, emitted as structured logs from the orchestrator: `sandbox_acquire`, `job_start`, `job_poll`, `job_end`, `sandbox_fallback`, `sandbox_findings_rejected`, `sandbox_reaped`. Each carries `run_id`, `sandbox`, durations.

## Approaches considered

- **Full in-sandbox job (chosen).** Costs a job protocol, credential injection and validation. Keeps secrets and write access out of the VM and keeps tool calls local.
- **Agent loop in the Function, each tool call a sandbox command.** Rejected. Every tool call is a network round trip, and the Function still holds the loop and the model keys, so the sandbox protects less.
- **Workflows as the runner.** See decision 1.

## Work breakdown

Each item is one PR, under about 400 hand-written lines, through `/self-review` and `/pr-loop`.

0. Spike: header injection and TLS per client (gates items 4 and 5). Sensitive-path denylist (`0vwz`), gating the flag.
1. Split `maybeSubmitReview` into agent stage, render stage and submit, with the durable `posting` state and owner-checked claim.
2. `src/sandbox-job/`: bundle, input and status protocol, `findings.json` schema, the validator and the external-boundary sanitizer.
3. `SandboxClient`, the in-memory fake, `SandboxBackend` and the Redis state machine with the cron sweeper endpoint.
4. Network policy: token and model-key injection, refresh.
5. `run_id` and sender added to the queued message, `runSandboxReview` wired into `review-run`, flag, fallback, events. A guarded end-to-end script (`pnpm sandbox:e2e`) that runs a real review on a real sandbox and costs about a cent per run.
6. Untrusted path and semaphore.

## Testing

Unit tests run against the fake `SandboxClient`. State machine tests cover admission, retry-after-crash (re-entering with an existing `run:<RUN_ID>`), session rotation, and reaper races. Crash injection covers each gap: after sandbox create, after launch, after the POST is accepted but before the response is persisted, termination at 800s, an orchestrator outage over three minutes with a live job, failure near the deadline, a sweep that finds a stale heartbeat on a live job, duplicate deliveries of the same run, a retry after the head moved, a first POST that completes after the lookup window (expected to produce one `duplicate_review` event from the post-POST or 15-minute scan and no further post), a crash between GitHub accepting the POST and the `posting_unknown` write, a fallback handoff against the original dedupe id, and a PR with a standing blocking bot review. Concurrent reviewers with different providers get a policy refresh test. The validator gets a corpus of hostile `findings.json` files: empty, fabricated, partial, fully rejected, forged resolution references and metadata markers, reference links, autolinks, images, HTML and mentions. The end-to-end script is the only test that touches Vercel, and it is excluded from CI by default.

## Left to the builder

File layout under `src/sandbox-job/` and `src/sandbox/`; poll interval (start at 5s); comment cap; the exact policy syntax from the SDK types; Redis key TTLs not already in the architecture doc.
