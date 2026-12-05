# Hosted reviewer tools via Vercel Sandbox: implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Run hosted PR reviews' agent loop inside a Vercel Sandbox holding the PR checkout, with credentials injected at the network boundary and everything posted by an orchestrator that validates the sandbox's output.

**Architecture:** The existing `review-run` function orchestrates (QStash for durability, Redis for run state). A `SandboxBackend` drives a persistent per-repo sandbox. A bundled `job.mjs` runs only the agent stage and writes `findings.json`. The orchestrator validates, renders and posts as `COMMENT`. Any pre-posting failure falls back to the diff-only review.

**Tech Stack:** TypeScript, Node (SDK only runs under Node), `@vercel/sandbox`, `@upstash/qstash`, Upstash Redis, zod, vitest, Biome.

**Spec:** `docs/superpowers/specs/2026-12-04-vercel-sandbox-orchestration-design.md`

**Scaffold:** Not a new project. Existing repo.

## Global Constraints

- Sandbox reviews post as `COMMENT` only. No `APPROVE` or `REQUEST_CHANGES` from sandbox output.
- The job has no GitHub API client and no write credential. Its only GitHub access is `git` over HTTPS with a `contents: read` token injected by network policy.
- The job returns findings only. Review body, provenance, metadata and check run are rendered outside the sandbox.
- Sandbox runs resolve no threads and never infer a resolution from a missing finding.
- Every string that reaches GitHub goes through one external-boundary sanitizer.
- Job budget 420s, fallback reserve 300s, function limit 800s, `FINISH_RESERVE_MS` 60s. POST client timeout 30s, invocation lease TTL 2 minutes.
- Reaper is a cron sweeper every 5 minutes with a 10-minute idle threshold.
- Sandbox path runs only when `REVIEWER_TUNING.toolLoop` is on and `RUNNER_IMAGE` is set. The sensitive-path denylist (bead `0vwz`) lands before the flag is enabled anywhere.
- Never disable lint rules. No inline comments. Each PR stays under about 400 hand-written lines, goes through `/self-review` then `/pr-loop`. The tasks below are stacked on this one branch's PR sequence per the spec's work breakdown.
- Run `pnpm` from the repo root; the SDK is imported only in `src/sandbox/client.ts`.

## Review Focus

- A QStash retry after the function died mid-poll resumes the same run and does not post twice.
- A POST that lands after a replacement worker's negative lookup (timeout shorter than lease).
- Hostile `findings.json`: empty, fabricated, huge, paths outside the PR, forged markers, mentions, images, HTML, reference links.
- Head SHA moves while a job runs: the run cancels, cleans up and posts nothing.
- Two reviewers with different providers on one repo sandbox: each keeps its provider key until its own job ends.

## File map

- `src/scheduler.ts`: message gains `runId`, `sender`.
- `src/sandbox/trust.ts`: `isTrustedForSandbox`.
- `src/sandbox/run-store.ts`: run record, lease, fenced writes.
- `src/review.ts`, `src/github-app.ts`: agent/render/submit split, posting state.
- `src/sandbox-job/`: `main.ts`, `protocol.ts`, `validate.ts`, `sanitize.ts`, esbuild bundle script.
- `src/sandbox/client.ts`, `src/sandbox/fake-client.ts`, `src/sandbox/backend.ts`, `src/sandbox/policy.ts`, `src/sandbox/sweeper.ts`, `api/github/sandbox-reaper.ts`.
- `src/sandbox/run-sandbox-review.ts`, wiring in `api/github/review-run.ts`.

---

### Task 0: Spikes and the denylist

**Files:** scratch scripts in the scratchpad (not committed); denylist (`isSensitivePath`) in `src/reviewer-tools/sensitive-paths.ts`, where `read_file` and `search` are implemented. `src/materialize/ripgrep.ts` and `src/materialize/blob-reader.ts` must call the same guard if they are ever wired into the sandbox job.

**Interfaces:**
- Produces: a written result in bead `ai-review-bot-gm2e` per client (Node `fetch`, git HTTPS, Anthropic SDK, OpenAI SDK, Gemini SDK): does network-policy header injection work through TLS interception. Produces `isSensitivePath(path: string): boolean`, used by both tools.

- [ ] **Step 1: Spike header injection.** On a real sandbox with a network policy injecting a test header, call an echo endpoint from each client and record whether the header arrives. Record results in the bead. If any client fails, stop and report: the credential design changes.
- [ ] **Step 2: Write failing denylist tests** (`returns true for .env and .env.local`, `returns true for private keys and .npmrc and .git-credentials`, `returns false for env.ts`), run them, see them fail.
- [ ] **Step 3: Implement `isSensitivePath` and apply it in `read_file` and `search`.** Confirm both tools refuse such paths and `search` skips such files.
- [ ] **Step 4: Run `pnpm test` and lint, commit.**

### Task 1: Run identity, sender and trust

**Files:** Modify `src/scheduler.ts`, the webhook handlers that call `scheduleReview`, `src/github-app.ts` claim handling. Create `src/sandbox/trust.ts`, `src/sandbox/run-store.ts`. Tests beside each.

**Interfaces:**
- Produces: `ReviewRunMessage` gains `runId: string` and `sender?: { login: string; type: string; permission?: "admin" | "write" | "read" | "none" }`. `isTrustedForSandbox(input: { sender?: ReviewRunMessage["sender"]; author: { login: string; type: string }; headRepoFullName: string; baseRepoFullName: string }): boolean`. `RunStore` with `get(runId): Promise<RunRecord | null>`, `put(runId, record, lease): Promise<void>` (fenced), `acquireLease(runId, owner, ttlMs): Promise<Lease | null>`, `renewLease(lease): Promise<boolean>`, `releaseLease(lease): Promise<void>`. `RunRecord.state` is `"created" | "running" | "collected" | "posting" | "posting_unknown" | "posted" | "cancelled" | "fallback"`.
- Consumes: existing `review-claim` Redis key, `dedupId`.

- [ ] **Step 1: Tests.** `keeps the same runId across a retry`, `dedupId for the fallback handoff differs from the original`, `isTrustedForSandbox rejects bot sender, fork head, missing sender, sender without write`, `claim release is owner-checked`, `a second lease acquire fails until TTL passes`, `renewLease fails after expiry`. See them fail.
- [ ] **Step 2: Implement.** Webhook generates a ULID `runId` and the sender before `scheduleReview`. Claim value becomes `{runId, startedAt}`, renewed by callers, deleted only by its owner. Fallback dedupe id is `<runId>:fallback` sanitized to QStash-safe characters.
- [ ] **Step 3: Run tests, lint, typecheck, commit.**

### Task 2: Split build into agent, render and submit; posting state machine

**Files:** Modify `src/review.ts` (`buildReview`, `buildReviewInner`), `src/github-app.ts` (`maybeSubmitReview`). Create `src/review-posting.ts`. Tests beside each.

**Interfaces:**
- Produces: `runReviewAgents(context: AgentStageContext): Promise<AgentStageResult>` with no GitHub or Redis dependency. `renderDecision(input: RenderInput): ReviewDecision` (pure). `submitReviewDecision(args: SubmitArgs, decision: ReviewDecision): Promise<void>`. `postWithState(deps: PostDeps, store: RunStore, lease: Lease, stored: StoredSubmission): Promise<"posted" | "posting_unknown">` implementing the Posting rules: persist the stored payload, then `posting`, marker lookup before POST, 30s POST timeout, `posting_unknown` on ambiguous errors.
- Consumes: Task 1 `RunStore`.
- The existing diff-only path must behave identically: `buildReview` composes the three stages and the existing tests pass unchanged.

- [ ] **Step 1: Read `buildReviewInner`** and choose the seam so the agent stage needs no octokit or KV. Record the chosen seam in the PR description.
- [ ] **Step 2: Tests** for `postWithState`: `posts the stored payload once`, `retry finds the marked review and records posted`, `ambiguous POST error records posting_unknown and the next attempt only looks`, `no POST before lease expiry when posting_unknown`, `a first POST completing after a replacement's negative lookup is not duplicated`. See them fail.
- [ ] **Step 3: Refactor** `buildReview` into the stages with the existing suite green first (no behavior change), then add `postWithState` and use it only from the sandbox path.
- [ ] **Step 4: Run the full suite, lint, typecheck. Commit. If over 400 lines, split into two stacked PRs at the refactor/posting boundary.**

**Task 2 outcome (recorded after Part A):** `renderDecision` is the diff-only renderer: it reads the stage's full trusted output, so it cannot serve the sandbox path. The sandbox path needs its own renderer, `renderSandboxDecision(findings, trusted)`, built from validated findings plus the orchestrator's own trusted inputs (decisions 7 and 9). It belongs to Task 3 (findings schema and validator) and Task 6 (wiring). `AgentStageContext` does not survive JSON as it stands, and replacing `Set` fields with arrays is not enough: it also holds callbacks (`openTools`), `ToolSession` cleanup functions, `auth.fetch` and further `ReadonlySet` fields. Task 3 therefore defines a JSON-only wire type (`AgentStageInput`) that the orchestrator builds from trusted inputs, and the job rebuilds the `Set`s, the tool opener and any sessions from it before calling `runReviewAgents`. Local OAuth `auth` is never serialized: the sandbox input omits it, and the job's model calls authenticate through the provider key the network policy injects (Task 5). The stage returns its `discards` and per-model token usage. USD cost needs rates, so the orchestrator ships a trusted pricing snapshot in `input.json` (or the rendered review shows cost as unavailable); it is not read from a KV-primed price table inside the sandbox.

### Task 3: Job protocol, validator, sanitizer, bundle

**Files:** Create `src/sandbox-job/protocol.ts`, `validate.ts`, `sanitize.ts`, `main.ts`, `scripts/bundle-job.ts`; tests beside each.

**Interfaces:**
- Produces: zod `JobInput` (PR metadata, files, diff, prior reviews, ledger, tool env, budgets), `FindingsFile` (findings with `path`, `line`, `severity`, `text`, `agent`, plus agent run facts), `JobStatus` (`running | done | failed`, timestamps). `validateFindings(file: unknown, trusted: { files: string[]; diffLines: Map<string, Set<number>> }, limits: Limits): { accepted: Finding[]; rejected: number }`. `sanitizeText(text: string): string`. `main(jobDir: string): Promise<void>`: reads `input.json`, builds a `CacheContext` from `src/materialize`, binds `openTools`, runs `runReviewAgents`, writes `findings.json` then `status.json` atomically. Bundle output `dist/job-<hash>.mjs`. Also produces `AgentStageInput` (the JSON-only wire form of `AgentStageContext`, with a pricing snapshot) and its rebuild function, a stage result that returns `discards` and per-model token usage, and `renderSandboxDecision(findings: Finding[], trusted: TrustedInputs): ReviewDecision` for COMMENT-only sandbox output. Its steps add tests: `AgentStageInput round-trips through JSON`, `the stage's discards are returned not mutated`, `renderSandboxDecision output is COMMENT regardless of findings`.
- Consumes: Task 2 `runReviewAgents`; `src/materialize/*`.

- [ ] **Step 1: Hostile-corpus tests** for `validateFindings` and `sanitizeText`: `drops findings whose path is not in the PR`, `drops lines not on the RIGHT side of the diff`, `rejects the whole run when every finding is rejected`, `ignores any event field`, `strips mentions images html and non-allowlisted links`, `strips reserved review markers`, `caps size and count`. See them fail.
- [ ] **Step 2: Implement protocol, validator, sanitizer.**
- [ ] **Step 3: Implement `main.ts`** with a test that runs it against a local fixture dir with a stubbed agent stage and checks `findings.json` and `status.json` land in `$JOBDIR` outside the worktree.
- [ ] **Step 4: Bundle script** with a test that the bundle imports nothing from `@vercel/sandbox` or Octokit. Run suite, lint, commit.

### Task 4: SandboxClient, fake, backend, sweeper

**Files:** Create `src/sandbox/client.ts`, `fake-client.ts`, `backend.ts`, `sweeper.ts`, `api/github/sandbox-reaper.ts`, cron entry in `vercel.json` (or a QStash schedule); tests beside each.

**Interfaces:**
- Produces: `SandboxClient` with `getOrCreate(name, opts)`, `currentSession(name)`, `run(session, cmd)`, `writeFiles`, `readFile`, `stop`, `update`, `extendTimeout`, `listCommands`. `fake-client.ts` implements it in memory. `SandboxBackend` implements `acquireSlot(input: RunInput): Promise<SlotRecord>`, `startJob(slot, input): Promise<JobRecord>`, `pollJob(job): Promise<JobStatus>`, `collect(job): Promise<Uint8Array>`, `cancelJob(job): Promise<void>`, `releaseSlot(slot): Promise<void>`, all idempotent per `runId`. State keys `sbx:<sandbox>`, `jobs:<sandbox>`, `lock:sbx:<sandbox>`, `run:<RUN_ID>`. `sweep(deps): Promise<{ stopped: string[] }>`.
- Consumes: Task 1 `RunStore`; architecture doc §2a and §2c.1.

- [ ] **Step 1: State-machine tests on the fake.** `get-or-create after a crash re-finds the sandbox`, `a duplicate launch exits and the retry adopts the live job`, `relaunch only when pid file absent and lock free`, `a live command with stale heartbeats is never stopped`, `session rotation never wakes a stopped sandbox`, `sweeper stops only idle sandboxes with no live job`, `sweeper repairs a missed earlier sweep`. See them fail.
- [ ] **Step 2: Implement client wrapper, fake, backend (launch wrapper script with `flock` and atomic pid-file rename), sweeper, endpoint, cron.**
- [ ] **Step 3: Run suite, lint, commit. Split into two PRs if over budget: client and backend, then sweeper.**

### Task 5: Network policy (gated by the Task 0 spike)

**Files:** Create `src/sandbox/policy.ts`; modify `src/sandbox/backend.ts`; tests beside.

**Interfaces:**
- Produces: `buildPolicy(jobs: ActiveJob[], tokens: { github: string }, keys: Record<string, string>): NetworkPolicy` (union across live jobs, allowed hosts only, injection headers per provider). `refreshPolicy(backend, sandbox): Promise<void>`: re-mints the GitHub token (reusing `mintRepoToken`) when older than 45 minutes and recomputes the union. Provider access disappears when the last job needing it ends.
- Consumes: Task 4 backend, `src/materialize/watch-credentials.ts` `mintRepoToken`.

- [ ] **Step 1: Tests.** `policy is the union of live jobs' providers`, `provider key removed when its last job ends`, `refresh during two concurrent jobs keeps both providers`, `token older than 45 minutes is re-minted`, `no write-scoped token is ever requested`. See them fail.
- [ ] **Step 2: Implement against the SDK's real policy types** (read them first).
- [ ] **Step 3: Run suite, lint, commit.**

### Task 6: `runSandboxReview` wiring

**Files:** Create `src/sandbox/run-sandbox-review.ts`; modify `api/github/review-run.ts` and `runScheduledReview` in `src/github-app.ts`; create `scripts/sandbox-e2e.ts` and a `sandbox:e2e` script in `package.json`; tests beside each.

**Interfaces:**
- Produces: `runSandboxReview(deps: SandboxReviewDeps, message: ReviewRunMessage): Promise<"posted" | "fallback" | "superseded">` and the sandbox events (`sandbox_acquire`, `job_start`, `job_poll`, `job_end`, `sandbox_fallback`, `sandbox_findings_rejected`, `sandbox_reaped`).
- Consumes: Tasks 1 to 5, including Task 3's `renderSandboxDecision` and `AgentStageInput`, and `postWithState`/`storeSubmission` from `src/sandbox/posting.ts` (callers call `storeSubmission` before `postWithState`, handle the `pending`, `unresolved` and `failed` results (on `pending` the caller must schedule a delayed same-run QStash re-entry at `retryAtMs` and keep doing so until the persisted lookup deadline, otherwise a lookup that outlives the invocation never resumes), and never fall back to diff-only once a run has reached `posting`). The real `PostDeps` adapter is Task 6's: `createReview` must enforce the `AbortSignal`, must not reuse `postReviewWithRetry` unchanged, and `listReviewsWithMarker` must paginate to the end and throw when the result is inconclusive. Recovery of an existing `run:<RUN_ID>` runs before the head-moved check, and the claim is taken with `resume: true` only together with the invocation lease. The trust inputs the message cannot carry (sender permission via the collaborator-permission API, PR author login and type, head and base repository ids, author association) are re-fetched at sandbox start: PR fields from `pulls.get` (admission requires the response `head.sha` to equal `message.headSha`, otherwise the run is superseded) and the sender's permission from the collaborator-permission endpoint; the values frozen on the queued message are a hint only, and any missing value selects the diff-only path. Admission requires flag, `RUNNER_IMAGE`, a known installation, `isTrustedForSandbox`, and no standing bot blocking review.

- [ ] **Step 1: Tests on the fake client.** `falls back to diff-only when acquire throws`, `falls back when every finding is rejected`, `enqueues a separate diff-only message when the failure leaves too little time`, `cancels and cleans up when the head moved during the run`, `a retry after the function died resumes polling`, `duplicate deliveries of one run do not double post`, `a PR with a standing REQUEST_CHANGES bot review goes diff-only`, `never falls back once posting has started`. See them fail.
- [ ] **Step 2: Implement `runSandboxReview` and wire it behind the flag.**
- [ ] **Step 3: Write the guarded e2e script** (needs Vercel auth, excluded from CI) and run it once against a real PR on a small repo. Record the posted review link and cost in the PR.
- [ ] **Step 4: Run suite, lint, commit.**

### Task 7: Untrusted path

**Files:** modify `src/sandbox/backend.ts`; create `src/sandbox/semaphore.ts`; tests beside.

**Interfaces:**
- Produces: `acquireUntrustedSlot` creating a non-persistent sandbox from the repo's latest snapshot, bounded by a Redis counting semaphore `sem:untrusted`, discarded in `releaseSlot`.
- Consumes: Task 4 backend. Tools stay closed for untrusted authors until bead `ii90` also lands, so this task ships behind its own check and does not enable them.

- [ ] **Step 1: Tests.** `semaphore admits up to the limit and releases on crash recovery`, `untrusted slot is discarded on release`, `untrusted runs never reuse the persistent sandbox`. See them fail.
- [ ] **Step 2: Implement, run suite, lint, commit.**
