# ai-review-bot: Repo Materialization, Caching & Dependencies Spec

## 0. Goal and principles

Give review agents full-file access to both sides of a PR (merge-base and head), plus ripgrep and Serena semantic search on head, while keeping per-PR setup close to zero in the common case.

- **Common case**: the git fetch is a small delta, checkout rewrites only changed files, dependencies are already installed, and the Serena index is warm.
- **Never block the first LLM call** on checkout, dependencies or indexing. The agent starts on the diff while everything else warms up.
- **All PR content is untrusted data**: code, config, lockfiles, symlinks, ignore files, tool config (`pyproject.toml` sections, `pyrightconfig.json`, `tsconfig.json`, `pnpm-workspace.yaml`), docs, comments and the PR description. This holds even for PRs classified "trusted" in §5. Trust only decides which environment a run uses and which manifests build the Python env (§9). It never turns PR text into instructions.
- **The agent is read-only.** It gets read and search tools only. No shell, no write tools, no network tools (§9).
- Target repos: Python, and TypeScript + Python.
- **Two execution backends, one procedure.** Both use the same model: one persistent environment per repo (a Vercel Sandbox, or the local machine) containing a shared git cache, shared package caches, and a pool of worktrees. Everything from §6 onward is job-layer code and runs identically in both (§2c). Only lifecycle, isolation and credentials differ (§2).
- **Shell snippets are specifications, not scripts.** Implement every command as an argv subprocess call (no shell, no string interpolation), check every exit status, and pass an explicit `env` to every child process (§4). Do hashing (`hashlib`) and locking (`fcntl.flock`) in code; macOS ships neither `sha256sum` nor `flock`. Create parent directories before creating files in them.
- **Pin and verify.** Every tool flag in this spec must be verified against the pinned version during image bring-up. Items marked **Verify** are known open questions.

## 1. Definitions

All of these come from the webhook payload or are derived in the orchestrator, and are passed to the job in `input.json` (§2c).

- `REPO_ID`: `repository.id`, GitHub's numeric repo ID. It's stable across renames and transfers, and it keys every path, sandbox name and Redis key. `OWNER`/`REPO` are display-only (tags, logs).
- `PR_NUMBER`, `DEFAULT_BRANCH` (`repository.default_branch`), `PRIVATE` (`repository.private`).
- `BASE_SHA`, `HEAD_SHA`: `pull_request.base.sha` and `pull_request.head.sha`. Always use these SHAs, never branch names: branches move and can be deleted.
- `MERGE_BASE`: the merge-base of `BASE_SHA` and `HEAD_SHA` (§5).
- `TRUST`: `trusted` or `untrusted` (§5).
- `TRUSTED_SHA`: the commit whose Python manifests build the env: `HEAD_SHA` if trusted, `MERGE_BASE` if untrusted (§9, §10).
- `RUN_ID`: a unique ID per review run (a ULID).
- `URL`: `https://github.com/$OWNER/$REPO.git`. No credentials in the URL (§9).
- `ROOT`: `$XDG_CACHE_HOME/ai-review-bot`. `XDG_CACHE_HOME` is always set explicitly by the bot (§4), never inherited.
- `CONFIG`: `$XDG_CONFIG_HOME/ai-review-bot`. Bot-owned config and templates.
- `CACHE`: `$ROOT/git/$REPO_ID.git`, a persistent, non-shallow, blobless bare repo.
- `WT`: a long-lived head checkout, `$ROOT/wt/$REPO_ID/wt-<n>`.
- `JOBDIR`: `$ROOT/jobs/$RUN_ID`. Per-run input, output and scratch, outside every worktree.
- `SANDBOX`: on Vercel, a persistent named sandbox for one repo: `rb-<REPO_ID>` (scale-out: `rb-<REPO_ID>-2`, …).
- `SLOT`: one leased worktree in one environment, the unit of exclusivity for one review job (§7).
- `DEFAULT_BRANCH_SHA`: `git -C "$CACHE" rev-parse "refs/heads/$DEFAULT_BRANCH"`.

## 2. Execution backends

### 2a. Vercel (primary)

Vercel Functions alone cannot run this: their filesystem is ephemeral and small, and duration is capped. The workload runs in **Vercel Sandbox** (Firecracker microVMs).

| Concern | Vercel product |
|---|---|
| GitHub webhook receiver | Vercel Function: verify the signature, dedupe deliveries, start the workflow, return 202 within GitHub's 10s timeout (§5) |
| Orchestration, retries, cancellation | Vercel Workflows: durable steps that are replayed and auto-retried (§2c.1). The Workflow SDK documents Python support; **Verify** it covers the features used here (sleep, cancellation, compensation steps). See ai-review-bot-to32.1. |
| Execution and persistence | Vercel Sandbox: persistent named sandboxes, one per repo by default |
| Runner image | Custom OCI image in Vercel Container Registry (§4) |
| Leases, job registry, sandbox state, dedupe, run tracking | Redis (Upstash via Vercel Marketplace) |
| Credentials | Sandbox network policy header injection; secrets never enter the VM (§9) |
| Non-search bots | Plain Vercel Function, no sandbox (§12) |

**Repo sandbox model**

- One persistent named sandbox per repo, `rb-<REPO_ID>`. It is a long-lived worker for that repo, not a per-job VM.
- Everything lives on the sandbox's root filesystem: the git cache, the uv cache, the pnpm store, Python envs, the worktree pool, per-worktree `node_modules`, Serena homes and Serena caches. Because it's all one filesystem, worktrees link from the shared caches instead of duplicating them.
- Concurrent trusted PRs on the same repo run as concurrent jobs in the same VM, each in its own leased worktree (§7). Shared caches are protected by `with_lock` (§3).
- Sizing: each concurrent job runs its own Pyright and tsserver. Budget roughly 3–4 GB RAM per concurrent job. A Pro sandbox maxes out at 8 vCPU / 16 GB (**Verify** current limits, see ai-review-bot-to32.1), which is about 4 concurrent jobs. Set the per-sandbox worktree maximum to match.
- Snapshots: Vercel snapshots on every stop. Set `keepLastSnapshots: {count: 2, deleteEvicted: true}`, so storage stays bounded and an untrusted run creating from the previous snapshot never hits an evicted one. Set `snapshotExpiration` to 90 days.
- Filesystem cap: 64 GB per sandbox. Alert at 80% (§14). Moving caches to a Vercel Drive is a last resort. If you do it, untrusted sandboxes can't share those caches (a Drive allows only one read-write mount), so they run with fresh local caches.
- Do not go coarser (one sandbox for all repos): it puts every repo under one 64 GB cap, mixes repos' private data into one snapshot, and one crash takes down every review.

**Scale-out**

When a repo's concurrent jobs exceed one sandbox's worktree maximum, create `rb-<REPO_ID>-2` (and so on) from the latest snapshot of `rb-<REPO_ID>`, so it starts warm. Route by PR affinity first, then by free worktrees. Every per-sandbox Redis key below is keyed by sandbox name, so scale-out needs no schema change. With ~4 jobs per sandbox, busy repos will scale out; that's expected.

**Sandbox lifecycle**

Redis keys:
- `sbx:<sandbox>` (hash): `state` = `stopped | starting | running | draining | stopping | maintenance`, `session_id`, `session_started_at`, `token_minted_at`, `last_job_end`, `last_maintenance`
- `jobs:<sandbox>`: a sorted set of `RUN_ID` → last heartbeat (unix seconds)
- `lock:sbx:<sandbox>`: the per-sandbox lock, with a 2-minute TTL and a fencing token. The admission and lifecycle paths renew it every 40 seconds while they hold it, so slow resume calls cannot outlive the TTL; a lost lock is logged and the fenced writes refuse. The sweeper does not renew: it bounds its work with a per-sandbox timeout and lets the lock lapse on a timeout.

Rules:
- **Pinned sessions**: always operate on the sandbox through a pinned session handle (`session_id`). A stopped persistent sandbox auto-resumes on any SDK call, so an unpinned call from a stale or cancelled step would wake it behind the state machine's back. With a pinned session, operations on an ended session error instead of resuming. Treat that error as "job lost" (§13).
- **Admission** (one critical section under the lock):
  1. Remove dead entries from `jobs:<sandbox>` (heartbeat older than 3 minutes).
  2. If the state is `starting`, `stopping`, `draining` or `maintenance`, release the lock, wait, and retry.
  3. If the state is `stopped`, set `starting`, create or resume the sandbox (`getOrCreate` with `resume: true`), run the resume cleanup (below), and set `running` with the new `session_id`. If resume fails with `snapshot_not_found`, recreate from the image and cold-bootstrap (§6, §7).
  4. If `session_started_at` is within 1 hour of the platform session cap (24 hours; **Verify**, see ai-review-bot-to32.1), set `draining` and drain-and-rotate: new jobs wait, live jobs finish, then stop, resume and set `running`.
  5. Refresh the network policy if the token is older than 45 minutes (§9).
  6. Add `RUN_ID` to `jobs:<sandbox>`.
- **Heartbeat**: the workflow's poll step updates the run's score every minute. It also extends the sandbox session timeout and renews the worktree lease (§7).
- **Job end** (compensation step, §2c.1): remove `RUN_ID`, set `last_job_end`, and start the reaper for this sandbox if one isn't already sleeping (`SET reaper:<sandbox> 1 NX EX 900`).
- **Reaper** (a durable workflow, one per sandbox at a time, no cron): sleep 10 minutes. Then, under the lock: if `jobs:<sandbox>` has no live entries and `last_job_end` is at least 10 minutes old, set `stopping`, stop the sandbox (this snapshots it), and set `stopped`. Clear `reaper:<sandbox>` either way.
- **Resume cleanup** (runs at every resume, before any job; no git process can be alive at that point): delete stale git lock files left by a crash or a mid-operation snapshot (`*.lock` under `$CACHE`, including `$CACHE/worktrees/*/`), run `git -C "$CACHE" worktree prune`, and delete `$ROOT/jobs/*` and `$ROOT/tmp/*`.
- Persistence happens only at stop. If the VM dies mid-run, changes since the last stop are lost. That's acceptable: everything in it is a rebuildable cache.

**Untrusted runs never touch a persistent sandbox**

- Create a **non-persistent** sandbox (`persistent: false`) from the latest snapshot of `rb-<REPO_ID>`. It starts warm (as of the last stop), and nothing it writes survives, so an untrusted PR can't poison the repo's caches for later runs.
- Run the resume cleanup, then use `wt-0` (it's a private copy). No lease or job registration is needed.
- If the repo has no snapshot yet, create it from the image and cold-bootstrap inside it.
- Global concurrency cap: `sem:untrusted` (a Redis counting semaphore, for example 10). Runs beyond the cap fail fast (`UntrustedCapacityError`) and fall back to the diff-only review, so a flood of fork PRs can't turn into a cost denial of service. Permits are scored by expiry, so a holder that crashes frees its permit after `sessionTimeoutMs + jobBudgetSeconds*1000 + 60s`; the heartbeat and a re-entering run refresh it. The sandbox is created by forking `rb-<REPO_ID>`, which copies the source's config except what the fork overrides (non-persistent, `deny-all` network policy, and empty `env`, `ports`, `tags`, `mounts` and `credentials`), then runs the resume cleanup under `deny-all` before anything else. If cleanup fails the sandbox is discarded and the run goes diff-only.
- Discard the sandbox in the compensation step, including on failure or cancellation.

**Running the job**

- The whole review job (agent loop plus tools) runs inside the sandbox. Tool calls stay local and fast. Model credentials are injected at the network boundary (§9).
- Start the job detached, wrapped in a hard timeout (`timeout --kill-after=30s 20m …`) and in its own process group.
- The job writes `findings.json` and `status.json` to `$JOBDIR`, which is outside the worktree, so the PR can't pre-plant either file. The orchestrator validates and posts the findings (§9). **The sandbox never holds or brokers a token with write access.**

### 2b. Local `watch` mode

- Same layout and procedure. The local machine plays the role of every repo sandbox at once and is always running, so there's no sandbox lifecycle. One watcher process owns the pool, enforced by an exclusive `flock` on `$ROOT/locks/watch.lock` at startup. Leases are in-process.
- At watcher startup, run the same resume cleanup as §2a (stale git locks, `worktree prune`, clear `jobs/` and `tmp/`).
- Event source (polling or forwarded webhooks) is out of scope. It must produce the same normalized events as §5, with the same dedupe and freshness checks.
- If the watcher runs as a launchd agent, set `HOME`, `XDG_CACHE_HOME` and `XDG_CONFIG_HOME` in the plist's `EnvironmentVariables`. launchd doesn't inherit the shell environment.
- macOS performance:
  - APFS clones work out of the box. Do not override uv or pnpm link modes.
  - Exclude `$ROOT` from Time Machine: `tmutil addexclusion "$ROOT"`.
  - Keep Spotlight out: `touch "$ROOT/.metadata_never_index"`.
- Isolation from the user's own tools:
  - Serena always runs with the bot's `SERENA_HOME` (§11), never `~/.serena`.
  - git runs with `GIT_CONFIG_GLOBAL=$CONFIG/gitconfig` (bot-owned) and `GIT_CONFIG_NOSYSTEM=1`.
  - pnpm is configured only through CLI flags (§10b). Never `pnpm config -g set`, which would rewrite the user's own global pnpm config.
- Credentials: the watcher holds the GitHub App key and mints repo-scoped, read-only installation tokens. git gets them through a credential helper (`credential.helper` in the bot gitconfig) that asks the watcher over a Unix socket. Tokens never appear in env vars, files or git config. The job process gets the model key in its env. Every child it spawns (git, rg, uv, pnpm, Serena, language servers) gets an explicit minimal env without it. Posting happens only in the watcher. **TypeScript port deviations.** The backend writes two gitconfigs: `gitconfig` (no helper) is `GIT_CONFIG_GLOBAL` for `env`, which every child inherits, and `gitconfig-credentials` adds the github.com helper and is `GIT_CONFIG_GLOBAL` only in `gitEnv`, which the bot's own git calls (clone, fetch, checkout, on-demand blob fetches) use. The socket is `$ROOT/run/git-credential.sock` in a mode 0700 directory, mode 0600 itself. The token asks for `contents: read` and `metadata: read` only. The server requires a random per-run nonce that only `gitEnv` carries (never a file); git passes its environment to the helper, which sends the nonce with the request. A child that has only the files on disk or `env` cannot ask. A process of the same user that can read another process's environment still can, which is acceptable only because tools open for trusted authors, whose repo access the token does not exceed, and because nothing that runs PR code may be given `gitEnv`. OS-level isolation is tracked in bead ai-review-bot-ii90.
- Untrusted PRs: local mode has no microVM. Hand untrusted PRs to the Vercel backend. If Vercel isn't configured, review them with the diff and blob reads only (§8): no checkout, no ripgrep, no dependencies, no Serena. Log it.

### 2c. Interfaces: two layers

There are two layers, and they must not be mixed:

- **Orchestrator layer** (§2c.1): runs outside the environment (workflow steps on Vercel, the watcher locally). It classifies trust, resolves the merge-base, acquires a slot, launches and polls the job, validates and posts results, and cleans up. Coarse-grained calls only.
- **Job layer** (§2c.2): runs *inside* the environment (the sandbox VM, or the local machine). §6 onward is job-layer code (§5 is orchestrator-side). It uses ordinary local subprocesses and files, identical in both backends. Nothing in the job layer goes through the Sandbox API.

Never route per-file or per-tool operations through the orchestrator layer. On Vercel, each call would be a network round trip to the Sandbox API.

#### 2c.1 Orchestrator layer

Workflow steps are replayed and auto-retried, so no live object may span steps. Everything passed between steps is a plain serializable record, and every step is idempotent, keyed by `RUN_ID`. Run state lives in Redis (`run:<RUN_ID>` hash: slot record, command ID, status).

```python
Trust = Literal["trusted", "untrusted"]
JobState = Literal["running", "ok", "stale", "busy", "failed", "lost"]


class RunInput(TypedDict):
    run_id: str
    repo_id: int
    owner: str
    repo: str
    private: bool
    pr_number: int
    default_branch: str
    base_sha: str
    head_sha: str
    merge_base: str | None      # None if the compare API failed; the job computes it (§5)
    trust: Trust
    trusted_sha: str | None     # None only when merge_base is None and trust is untrusted; the job resolves it
    exclude_paths: list[str]    # binaries and oversized files from the PR files API (§8)


class SlotRecord(TypedDict):
    run_id: str
    repo_id: int
    sandbox: str | None         # None in watch mode
    session_id: str | None
    worktree: str               # absolute path of WT
    ephemeral: bool             # True for untrusted sandboxes


class JobRecord(TypedDict):
    run_id: str
    slot: SlotRecord
    command_id: str | None      # Vercel command ID
    pid: int | None             # watch mode


class JobStatus(TypedDict):
    state: JobState
    reason: str | None
    phase: str | None           # for example "deps_done" (§9 network phases)


class Backend(Protocol):
    async def acquire_slot(self, run: RunInput) -> SlotRecord: ...      # admission + lease; returns the existing record if retried
    async def start_job(self, run: RunInput, slot: SlotRecord) -> JobRecord: ...   # writes input.json; reuses the command if retried
    async def poll_job(self, job: JobRecord) -> JobStatus: ...           # heartbeat, lease renewal, session extension
    async def collect(self, job: JobRecord) -> bytes: ...                # reads $JOBDIR/findings.json
    async def cancel_job(self, job: JobRecord) -> None: ...              # kills the process group and confirms exit
    async def release_slot(self, slot: SlotRecord) -> None: ...          # compensation: lease, job registry, reaper, ephemeral discard
```

- `acquire_slot` and `start_job` first look up `run:<RUN_ID>`. If a slot or command already exists, they return it instead of acquiring or starting again. This makes retries safe.
- `release_slot` runs as an explicit compensation step on success, failure and cancellation. It is idempotent. It calls `cancel_job` first if the job may still be running, and releases the lease only after the job's process group has exited.
- Watch mode uses the same methods, called directly by the watcher. For local convenience, wrap acquire/release in a plain `@asynccontextmanager` function (not an `async def` returning a context manager).
- `CommandResult` is not part of this interface: the orchestrator never runs ad hoc commands in the environment.

#### 2c.2 Job layer

All job-layer helpers are plain local code. The long-lived processes the job needs (`git cat-file --batch` here, Serena and its language servers in §11) are child processes of the job, spawned with `asyncio.create_subprocess_exec` in the job's process group, each with an explicit env, and terminated in the job's `finally`.

```python
class BlobResult(TypedDict):
    oid: str
    type: Literal["blob", "tree", "commit"]
    size: int
    content: bytes | None       # None for tree/commit, binary, LFS pointer, or truncated
    binary: bool
    lfs_pointer: bool
    truncated: bool


class BlobReader(Protocol):
    """Reads files at a given commit from the git object store, without a checkout."""

    async def read(self, rev: str, path: str) -> BlobResult | None: ...
    async def aclose(self) -> None: ...
```

`GitBlobReader` serves all `read_file` calls, for **both** sides (§8):
- A small pool (for example, 3) of `git --git-dir=$CACHE cat-file --batch -Z` processes per job. Each request goes to an idle process, so one lazy network fetch doesn't stall every other read. `-Z` makes input and output NUL-delimited, so paths containing newlines are safe; it needs git >= 2.43, and the image pins >= 2.49.
- Request: `<rev>:<path>\0`. Response header: `<oid> <type> <size>\0`, then exactly `size` bytes, then `\0`.
  - `… missing\0` or `… ambiguous\0` → `None` (log `ambiguous`).
  - `tree` (a directory) or `commit` (a submodule) → a result with no content.
- Each process handles one request at a time (guard it with an `asyncio.Lock`). Read the header with `readuntil(b"\0")` and the body with `readexactly(size + 1)`. Never use line-based reads; blobs are binary.
- Over the size cap (for example, 2 MB): still drain exactly `size + 1` bytes to keep the stream in sync, then return `truncated=True`. The cap limits context, not network: the blob has already been fetched.
- Binary: a NUL byte in the first 8 KB. LFS pointer: content starts with `version https://git-lfs.github.com/spec/`. Both return no content.
- Reject paths that are absolute, contain `..` segments, or start with `.git/`.
- If a process exits or its pipe breaks, respawn it once and retry the request. Then fail the read.
- `aclose()` closes every process's stdin and waits for exit.

## 3. Filesystem layout (sandbox or local machine)

```
$ROOT/
  git/<repo_id>.git                     # CACHE
  wt/<repo_id>/wt-<n>/                  # worktree pool (slots)
  wt/<repo_id>/wt-<n>.ready             # marker: worktree fully created (§7)
  serena-home/<repo_id>/wt-<n>/         # SERENA_HOME per worktree (§11)
  py-envs/<repo_id>/<envkey>/           # uv venvs (§10a)
  jobs/<run_id>/                        # JOBDIR: input.json, status.json, findings.json, pr.patch, scratch
  uv-cache/                             # UV_CACHE_DIR
  pnpm-store/                           # pnpm content-addressable store
  tmp/                                  # scratch on the same filesystem
  locks/                                # all lock files
  meta/<repo_id>/repo.json              # owner/repo names, default branch
  meta/<repo_id>/wt-<n>.json            # last PR served, last MERGE_BASE, last index
```

Rules:
- Everything stays on one filesystem, so uv and pnpm link instead of copying, and renames are atomic. Leave link modes at the tool defaults (uv defaults to `clone` and falls back to hardlink or copy; pnpm's `auto` behaves the same).
- Nothing may write into `node_modules` or a venv's `site-packages` after install. With hardlinks, files share inodes with the caches, so an in-place write would poison every worktree. The agent has no write tools (§9), and Serena runs read-only (§11). The bot's own marker files are new files, which is fine.
- `with_lock(name)`: an exclusive `fcntl.flock` on `$ROOT/locks/<name>.lock` for the duration of the block. Lock files are never deleted. Lock names: `<repo_id>.git`, `<repo_id>.pool`, `<repo_id>.wt-<n>`, `pyenv-<repo_id>-<envkey>`.
- Use `$ROOT/tmp/` and `$JOBDIR` for all scratch, never `/tmp`.

**TypeScript port deviations.** Node has no `flock`, so the lock is a pid-owned lock file in `$ROOT/locks/`, created atomically with the owner inside and deleted on release (contradicting "never deleted" above). A dead owner pid makes it stale and it is taken over. `clearLockDir` removes every lock, temp and takeover file at resume or startup, because snapshot restores restart pids. Lock names must match `[A-Za-z0-9._-]+`.

## 4. Runner image (baked, never installed at runtime)

Vercel: a custom image built `linux/amd64` on top of `joeblackwaslike/debian` (trixie), pinned by index digest, and pushed to Vercel Container Registry. Details of the image and its boot:

- Vercel only pulls custom images from Vercel Container Registry, so a build that lands anywhere else cannot boot.
- The image must include `/bin/bash`.
- The base ships a `dumb-init` ENTRYPOINT and Vercel runs none, so the image clears it.
- The image boots in a Vercel Sandbox (see the Task 8 entry in [the runner image plan's Findings](../superpowers/plans/2026-12-01-runner-image.md)).
- The image defines a `vercel-sandbox` user (uid 1000) as its default `USER`, and a live sandbox runs commands as that user (checked on `runner:dev-9272906`). That process has every capability (`CapEff` `000001ffffffffff`), so file permissions do not stop it: writes under `/opt/ai-review-bot`, `/usr/local/bin` and `/etc` all succeeded. The offline Docker checks run without those capabilities, so they do not show what a live sandbox does. Dropping the bounding set, clearing the capability sets with `capset` and setting no-new-privs before exec restored it in a live sandbox, with `git` and `pnpm` still working. The image ships `/usr/local/bin/capdrop` for this: it clears the ambient, bounding, effective, permitted and inheritable sets, sets no-new-privs, checks `/proc/self/status`, and execs the command, or exits 70 without running it if any step failed. The job layer must start every command that touches untrusted input through it, with absolute paths (`/usr/local/bin/capdrop /usr/local/bin/node ...`) and an explicit `PATH`, so a planted binary cannot stand in for either. A command started without it still holds every capability and can write to `/opt`. No process that keeps its capabilities may read or execute anything a run can write (`$HOME`, the checkout, `node_modules`, git config and hooks), or the run gets them back. The bounding set is cleared only when the process holds `CAP_SETPCAP`, as a live sandbox's does; otherwise the empty permitted set and no-new-privs carry the guarantee. Unprivileged user namespaces stay available to the run and give it capabilities inside the new namespace only, which cannot write the root-owned files here but widens kernel attack surface. `docker/runner/verify/live-sandbox-capdrop.sh` checks this in a live sandbox (`vercel sandbox run --image runner:<tag> --rm -- bash -c "$(<docker/runner/verify/live-sandbox-capdrop.sh)"`); on `runner:dev-capdrop` it showed `opt=0` without the wrapper and `opt=1`, `bin=1`, `etc=1`, `home=0` with it, with git, pnpm, uv, rg and Serena still running.
- `docker/runner/` holds the Dockerfile, the Serena config template and the verify tests. `docker/runner/verify/run-suites.sh` runs the offline suites in the `test` target.
- Local: the same tools via Nix or Homebrew, at the same pinned versions. Homebrew doesn't ship pnpm 12 yet, so install it with Nix, or with `pnpm self-update <pinned 12.x version>`.

- git >= 2.49 (no git-lfs installed: LFS files stay as pointer text), ripgrep, uv, pnpm, Node LTS, GNU coreutils `timeout`, `ps` (procps) and `flock` and `setsid` (util-linux), which the sandbox backend and launch wrapper call. Pin every version in `src/materialize/tool-versions.ts`; the Dockerfile reads them from there.
- The Node tarball, the uv archive and the git tarball are each pinned by sha256 and checked at build time. Serena's Python dependencies are pinned with hashes in `docker/runner/serena-requirements.txt` and installed with `--require-hashes`, so a rebuild gets the same packages. pnpm and Pyright are installed with `npm ci` from the committed `docker/runner/npm/*/package-lock.json`, which carries a sha512 integrity hash for every package. TypeScript and typescript-language-server are installed by `serena download-ls-dependencies` and are pinned by version only, so the build trusts the npm registry for them; ai-review-bot-s854 tracks adding integrity pins for those two.
- git comes from a source tarball. Trixie ships 2.47.3 and trixie-backports has no git package, so apt cannot meet the 2.49 floor. ripgrep, coreutils, procps and util-linux come from apt. The image then removes the privilege tools those packages bring (`su`, `runuser`, `nsenter`, `unshare`, `setpriv`, `agetty`, `sulogin`, `sysctl`, `/etc/pam.d`) and strips any remaining setuid bit.
- apt reads a dated snapshot of snapshot.debian.org (`TOOL_VERSIONS`), so a rebuild gets the same packages. apt needs `Acquire::Check-Valid-Until=false` because snapshot Release files carry an expiry date.
- **pnpm 12.x** (pin an exact version). pnpm 12 is a Rust rewrite that keeps pnpm 11's commands, flags, settings and lockfile format, and installs much faster from a warm store. npm's `latest` tag points at 12.25.1 as of 2026-12-01; pin the exact version anyway (`src/materialize/tool-versions.ts`). Because it's a reimplementation, the §10b pnpm hardening test must pass against the pinned 12.x version before it ships, and again on every pnpm upgrade. It passes against 12.25.1 in the `test` image target, offline (the hardening suite in `docker/runner/verify/run-suites.sh`). That offline run uses a local canary server and checks the install's own behavior, not firewall logs, so the §10b criterion that firewall logs show no blocked or unexpected egress under the §9 network policy is still open and belongs to the network-policy bead (ai-review-bot-gm2e). If a security flag fails on 12, fall back to the newest pnpm 11.x for that image release; never weaken the flags.
- CPython 3.11, 3.12 and 3.13, each pinned to an exact patch release, installed via uv into `/opt/ai-review-bot/python`. The tree is root-owned and not world-writable, so it is read-only to the image's default `vercel-sandbox` user once capabilities are dropped; a live sandbox grants that user every capability, so the job layer must drop them first (ai-review-bot-to32.3).
- Serena (pinned), plus a pre-provisioned Serena home template at `/opt/ai-review-bot/serena-home`. It contains the bot's `serena_config.yml` (§11) and the TypeScript language-server pair that untrusted projects require (§11). Pyright is not in the home. It is installed with npm at the fixed path `/opt/ai-review-bot/pyright` and reached through `ls_path`. The image build runs `serena download-ls-dependencies typescript` to fill the home, with the versions pinned in `ls_specific_settings` (§11), instead of running Serena against a sample project, because that command installs the language servers without registering a project path in the home. The sample project in `docker/runner/sample/` is used by the verify tests.

**Base environment**: pass this explicitly to every command (`runCommand` doesn't source a profile) and to every child process. Never inherit the host or VM environment wholesale.

```bash
HOME=<the VM user's home, or the user's home locally>
XDG_CACHE_HOME="$HOME/.cache"
XDG_CONFIG_HOME="$HOME/.config"
PATH=<image tool dirs only>
GIT_TERMINAL_PROMPT=0
GIT_LFS_SKIP_SMUDGE=1
GIT_CONFIG_NOSYSTEM=1
SERENA_USAGE_REPORTING=false
GIT_CONFIG_GLOBAL="$XDG_CONFIG_HOME/ai-review-bot/gitconfig"
UV_CACHE_DIR="$ROOT/uv-cache"
UV_PYTHON_INSTALL_DIR=/opt/ai-review-bot/python
UV_PYTHON_DOWNLOADS=never
UV_NO_CONFIG=1
UV_NO_PROGRESS=1
SSL_CERT_FILE=<system CA bundle>
NODE_EXTRA_CA_CERTS=<system CA bundle>
```

`buildEnv` sets the two CA variables only when the caller passes `caBundle`, and `extra` cannot override them then.

- `UV_PYTHON_DOWNLOADS=never`: a repo that needs a Python version not in the image fails fast (skip Python deps and log it). Nothing is downloaded at runtime.
- `UV_NO_CONFIG=1`: uv ignores `uv.toml` and user-level config files. It does not ignore `[tool.uv]` in the repo's `pyproject.toml`. Verified with uv 0.13.7 (security review of the TypeScript port): `no-build=false`, `index-url`, `python-install-mirror`, `cache-dir`, `compile-bytecode` and `extra-build-dependencies` in `[tool.uv]` had no effect on `uv sync --frozen --no-build`, which installs from `uv.lock` alone. `--frozen` and `--no-sources` cannot be combined, and a frozen sync does not consult `[tool.uv.sources]`. `uv pip compile` takes `--no-sources`.
- TLS: header injection terminates TLS at the sandbox firewall for injected hosts. git uses the system store; Python, uv and Node use the bundles set above. **Verify** with one test request per client (git, uv, the Python model SDK, pnpm). Not answered by the image build, which has no firewall; it needs a live Vercel Sandbox. See ai-review-bot-to32.1.
- Model SDKs that refuse to start without an API key get a placeholder (for example, `ANTHROPIC_API_KEY=injected`) on Vercel. The firewall replaces the header.

## 5. Events, trust and merge-base (orchestrator)

**Events that start a review**: `pull_request` with action `opened`, `reopened`, `synchronize`, `ready_for_review`, or `edited` with `changes.base` present (base branch retargeted). Skip drafts unless configured otherwise.

**Events that cancel**: `closed` and `converted_to_draft`. `closed` also deletes the PR's affinity keys; the PR's git refs are pruned in maintenance (§14).

**Webhook Function**:
1. Verify the signature.
2. `SET delivery:<X-GitHub-Delivery> 1 NX EX 86400`. If it was already set, return 200 (GitHub redelivers).
3. Start the workflow and return 202. Do nothing slow here.

**First workflow step: freshness, supersession and dedupe**
1. `GET /repos/{owner}/{repo}/pulls/{PR_NUMBER}`. If the PR is closed, or its current `head.sha`/`base.sha` don't match this event's `HEAD_SHA`/`BASE_SHA`, the event is stale (GitHub delivers out of order). Exit without cancelling anything.
2. `SET review:<REPO_ID>/<PR_NUMBER>/<HEAD_SHA>/<BASE_SHA> <RUN_ID> NX EX 86400`. If it was already set, don't review the same commits twice (a manual re-review bypasses this).
3. Atomically swap `pr:<REPO_ID>/<PR_NUMBER>:run` to `{run_id, head_sha}` (Lua). If it held another run, cancel that run (its compensation step releases everything).

**Trust classification**. Trusted only if all of these hold; otherwise untrusted:
- `pull_request.head.repo` is non-null, and `head.repo.id == base.repo.id` (not a fork; a deleted fork has a null head repo)
- `pull_request.author_association` is `OWNER`, `MEMBER` or `COLLABORATOR`
- The event `sender` has write access to the repo (collaborator permission API, cached for 10 minutes), because others can push to a trusted author's branch
- Neither author nor sender is a bot account (`type == "Bot"`, for example `dependabot[bot]` or `renovate[bot]`). Dependency-update PRs change lockfiles to versions nobody has vetted yet.

**Merge-base**:

```
GET /repos/{owner}/{repo}/compare/{BASE_SHA}...{HEAD_SHA}
→ .merge_base_commit.sha
```

- Using SHAs means the result can't race a push to base and doesn't fail when the base branch is deleted.
- This matches the base GitHub uses for the PR's "Files changed" diff, so review comments map onto GitHub's diff lines.
- Fallback (404, timeout, or error): pass `merge_base: null`. The job computes `git -C "$CACHE" merge-base "$BASE_SHA" "$HEAD_SHA"` after the fetch (§6). This works because `CACHE` is blobless but not shallow, so the full commit graph is local. If there are several merge-bases (criss-cross history), log it and use the first. If there is none (unrelated histories), exit `failed`.
- After computing `MERGE_BASE`, set `TRUSTED_SHA` (§1).

**PR files** (for `exclude_paths`): `GET /repos/{owner}/{repo}/pulls/{PR_NUMBER}/files` (paginated, at most 3,000 files). Exclude entries with no `patch` field (binary, or too large for GitHub to diff) and entries above a configured change count. Pass them to the job so the patch step doesn't download them (§8).

## 6. Git cache

**Bootstrap** (first time per repo per environment), under `with_lock("<repo_id>.git")`:

```bash
P="$ROOT/tmp/$REPO_ID.git.partial"
rm -rf "$P"                                   # leftover from a crashed attempt
git clone --bare --filter=blob:none --no-tags --single-branch --branch "$DEFAULT_BRANCH" -- "$URL" "$P"
git -C "$P" config remote.origin.fetch "+refs/heads/$DEFAULT_BRANCH:refs/heads/$DEFAULT_BRANCH"
git -C "$P" config gc.auto 0
git -C "$P" config maintenance.auto false
git -C "$P" config fetch.writeCommitGraph true
git -C "$P" config core.symlinks false
git -C "$P" config core.hooksPath /dev/null
git -C "$P" config transfer.fsckObjects true
git -C "$P" config fetch.fsckObjects true
mv "$P" "$CACHE"                              # atomic: a half-cloned CACHE never exists
```

- `--single-branch` clones only the default branch's history. PR commits are fetched by SHA.
- A bare clone sets no fetch refspec, so set one explicitly. Without it, the housekeeping fetch does nothing.
- `core.symlinks false`: symlinks in the repo are checked out as small text files containing the link target, so no checked-out path points outside the worktree.
- `core.hooksPath /dev/null`: no hooks ever run.
- Never make `CACHE` shallow. Never use `--filter=tree:0`: trees then get fetched lazily one at a time, which makes diffs slow.

**Per-PR fetch**, under `with_lock("<repo_id>.git")`:

```bash
git -C "$CACHE" fetch --filter=blob:none --no-tags --no-write-fetch-head origin \
  "+$HEAD_SHA:refs/rb/pr/$PR_NUMBER/head" \
  "+$BASE_SHA:refs/rb/pr/$PR_NUMBER/base"
```

- Store fetched SHAs under refs. Negotiation only advertises refs as "haves", so without these refs every fetch re-downloads everything since the clone. With them, a one-commit push is a one-commit delta. The refs also keep the commits safe from gc.
- `BASE_SHA` brings `MERGE_BASE` with it (it's an ancestor), which enables the §5 fallback.
- If fetching `HEAD_SHA` by SHA fails: fetch `+refs/pull/$PR_NUMBER/head:refs/rb/pr/$PR_NUMBER/head`, then check `git rev-parse refs/rb/pr/$PR_NUMBER/head` equals `HEAD_SHA`. If it doesn't (force-pushed since), exit `stale`.
- Readers (diff, cat-file, checkout) don't take the lock. git writes packs and refs atomically.
- Auth: on Vercel, injected by the network policy (§9). Locally, the credential helper (§2b).

**TypeScript port deviations.** The clone adds `--branch <default>` so the cache tracks the default branch even when origin's HEAD points elsewhere. The refspec is `+refs/heads/X:refs/heads/X`. Object checks are on (`transfer.fsckObjects`, `fetch.fsckObjects`). Every git call has a timeout (default 10 minutes) and is killed when it expires. A repository URL that embeds credentials is rejected (any password, or a username on http and https; `ssh://git@host` is fine). Default branch names are restricted to `[A-Za-z0-9._/-]` (no `+`, `@` or `#`) on purpose, so a name can never be read as a refspec modifier or revision syntax.

## 7. Worktrees

**Create** (pool growth), under `with_lock("<repo_id>.pool")`. Allocate the next free index `<n>` inside this lock.

```bash
git -C "$CACHE" worktree add --no-checkout --detach "$WT" "$DEFAULT_BRANCH_SHA"
git -C "$WT" sparse-checkout set --no-cone '/*' '!/.serena/'
git -C "$WT" checkout --detach "$DEFAULT_BRANCH_SHA"
seed_serena_home "$WT"        # §11
serena project index          # cwd=$WT, SERENA_HOME set (§11)
touch "$WT.ready"             # last step
```

- A worktree without `$WT.ready` is garbage. Remove it (`worktree remove --force`, then delete its Serena home and meta), run `worktree prune`, and create it again. Never lease it.
- The sparse pattern means the repo's `.serena/` is never written to disk. The bot's own `.serena/` lives at that path as untracked files.

**Lease policy**. Among free worktrees (no lease held, `.ready` present), prefer:
1. The worktree that last served this PR number (`pr:<REPO_ID>/<PR_NUMBER>:wt`)
2. One whose last checkout shares this `MERGE_BASE`
3. The least-recently-used

If none are free and the sandbox is below its worktree maximum, create one. Otherwise, try the next sandbox (scale-out, §2a) or wait.

**Lease mechanics (Vercel)**:
- Acquire: `SET lease:<sandbox>:wt-<n> {"run_id":…,"command_id":null} NX PX 300000`. `start_job` fills in `command_id`.
- Renew: every minute from `poll_job`, using a Lua compare-on-`run_id`-then-`PEXPIRE`. A plain `PEXPIRE` could resurrect a lease another run now holds.
- Release: Lua compare-and-delete on `run_id`, only after the job's process group has exited (§2c.1).
- The Redis lease is the scheduler. **The authoritative guard is in the VM**: the job takes a non-blocking exclusive `flock` on `with_lock("<repo_id>.wt-<n>")` at startup and holds it for its whole life. If it can't get the lock, it exits `busy` and the orchestrator picks another worktree. This keeps two jobs out of one worktree even if a lease expires while a job still runs.

**Per-PR update** (inside the job, holding the worktree flock):

```bash
git -C "$WT" checkout --detach --force "$HEAD_SHA"
git -C "$WT" clean -ffdx -e node_modules -e .serena
```

- `-e node_modules` and `-e .serena` match at every depth; with `-x`, git still honors `-e` patterns. Never run `git clean -x` without these excludes. Nothing else the bot writes lives in the worktree (`JOBDIR` is outside it).
- If checkout or clean fails, delete `$WT.ready` (the worktree is rebuilt later), exit `failed` with reason `worktree_broken`, and let the orchestrator retry once on another worktree.
- Untrusted runs only (ephemeral sandbox): after checkout, sanitize tool config that can make a language server execute repo-controlled programs (§9): delete `pyrightconfig.json` files and remove the `[tool.pyright]` and `[tool.basedpyright]` tables from `pyproject.toml` files (edit with a TOML library). The sandbox is throwaway, so editing the checkout is fine.
- Every run, trusted or untrusted: the job layer must strip `venvPath`, `venv` and `pythonPath` from `[tool.pyright]` so Pyright uses the bot's interpreter (§9, §11). A trusted run keeps the rest of the table. Not yet implemented, tracked in ai-review-bot-t0c.24.
- Afterwards, record the PR number and `MERGE_BASE` in `meta/<repo_id>/wt-<n>.json` (and in Redis on Vercel) for lease affinity.

**TypeScript port deviations.** The per-run strip of `venvPath`, `venv` and `pythonPath` above has no code in `src/materialize` yet (ai-review-bot-t0c.24). Untrusted runs delete rather than edit tool config: every `pyrightconfig.json`, and every `pyproject.toml` that mentions pyright, contains a `\u` escape, is a symlink or other non-file, is unreadable or is over 1 MB (names matched case-insensitively, at any depth, `node_modules` included; the walk skips only `.git` directories and the root `.serena` directory, which the sparse checkout never materializes). The deletion fails closed because the line-based table edit was bypassable (inline tables, quoted keys, multi-line strings) and no TOML library is a dependency. The forced checkout of the next update restores every deleted file that git tracks, wherever it sits. Deleted files that git does not track are not recreated, and `clean` preserves `node_modules` and `.serena` rather than rebuilding them: an installed package config under `node_modules` that an untrusted run deleted stays gone for later runs on that worktree. The code does not record that a worktree served an untrusted run, so a later trusted run can reuse it with those files missing.

## 8. Agent file access

**Diff** (computed in the job against `CACHE`, written to `$JOBDIR`):

```bash
git -C "$CACHE" diff --no-ext-diff --no-textconv -M -z --name-status "$MERGE_BASE" "$HEAD_SHA" -- . <exclude pathspecs>
git -C "$CACHE" diff --no-ext-diff --no-textconv -M "$MERGE_BASE" "$HEAD_SHA" -- . <exclude pathspecs> > "$JOBDIR/pr.patch"
```

- `<exclude pathspecs>` are `:(exclude,literal)<path>` for each entry in `exclude_paths` (§5), so binaries and huge files are never downloaded. If there are more than about 1,000 exclusions, skip the full patch: produce per-file patches on demand instead.
- Use the same rename detection (`-M`) in both commands, so the file list and the patch agree. Expose each file's `old_path` for renames, so base-side reads use the old path.
- The patch command batch-prefetches both sides' blobs for the included files.
- Large PRs: if the PR touches more than a configured number of files, or the patch exceeds a configured size, review a prioritized subset (source first; generated, lockfile and vendored paths last) and say so in the summary. Never truncate silently.
- Excluded, binary and LFS files are reported by name only. Submodule changes are reported as pointer changes.

**`read_file(side, path)`**: always `GitBlobReader.read(rev, path)`, with `rev = MERGE_BASE` for base and `HEAD_SHA` for head. It never reads the worktree, so:
- the agent gets correct head content even before checkout finishes (the worktree may still hold the previous PR's files), and
- symlinks, `..` and absolute paths can't reach anything outside the repo's object store.

**Disk-based tools** (ripgrep, Serena) are registered with the agent only after the job emits `checkout_done` (§13). Before that, the worktree may hold another PR's files.

**ripgrep**: `rg --no-ignore --hidden --no-follow --glob '!.git' --glob '!**/node_modules/**' --glob '!.serena/**' -- <pattern>`, with `cwd=$WT`.
- `--no-ignore` is required. Otherwise a PR could hide a tracked file from search by listing it in `.gitignore`, `.ignore` or `.rgignore`.
- Cap matches and output size.

**Prefetch** (when the agent asks for a known set of base or head paths): resolve their blob IDs with `git -C "$CACHE" ls-tree -z <rev> -- <paths>`, then fetch them in one call:

```bash
git -C "$CACHE" -c fetch.negotiationAlgorithm=noop fetch origin --no-tags \
  --no-write-fetch-head --recurse-submodules=no --filter=blob:none --stdin < "$JOBDIR/oids.txt"
```

**Base-side search** (only if an agent truly needs it): `git -C "$CACHE" worktree add --detach "$JOBDIR/base" "$MERGE_BASE"`, searched with the same ripgrep flags, removed (`worktree remove --force`) in the job's `finally`.

## 9. Trust policy, isolation and credentials

**What trust means.** "Trusted" (§5) means we accept that the PR's author could execute code inside the repo's persistent sandbox. Pyright runs the env's interpreter, and `.pth` files in wheels from a trusted lockfile run with it. The repo sandbox holds no secrets, so the worst case is poisoning that repo's caches and reviews. "Untrusted" means nothing from the PR may execute anywhere persistent, and as little as possible even in the throwaway sandbox.

| | Trusted | Untrusted (forks, bots, outside contributors) |
|---|---|---|
| Vercel environment | Repo sandbox, leased worktree | Non-persistent sandbox from the repo snapshot, discarded after |
| Local `watch` | Worktree pool | Delegate to Vercel; else diff + blob reads only |
| Python env built from | `HEAD_SHA` manifests | `MERGE_BASE` manifests |
| Node install from | head lockfile | head lockfile |
| Install scripts, pnpmfiles, builds | never | never |
| LSP tool config from the repo | used | stripped (§7) |
| GitHub token in the VM's network policy | read-only, this repo | read-only, this repo; **none** for public repos |
| Who posts the review | orchestrator, outside the sandbox | orchestrator, outside the sandbox |

**Code that must never come from the PR**
- Language servers and their runtimes. Serena pins tsserver to its own install only for projects it considers untrusted, so the bot's Serena config marks every project untrusted (§11). Otherwise typescript-language-server runs the workspace's `node_modules/typescript`, which an untrusted lockfile controls.
- Interpreters named by repo config. Pyright can be pointed at an arbitrary executable via `[tool.pyright]` or `pyrightconfig.json`; untrusted runs strip that config (§7). Every run, trusted or not, must also strip the interpreter-selecting keys (`venvPath`, `venv`, `pythonPath`) from `[tool.pyright]` (not yet implemented, tracked in ai-review-bot-t0c.24), because setting `VIRTUAL_ENV`/`PATH` (§10a) does not override them and Serena has no setting that does. Trusted runs keep the rest of the table, and a trusted repo loses only its own venv setting.
- Package-manager code: pnpmfiles, `packageManager` version switching, lifecycle scripts, sdist builds. All disabled by flags (§10).

**Agent tool surface** (all read-only):
- the diff and `read_file` (§8)
- ripgrep (§8)
- Serena's symbol, reference and overview tools, read-only, shell tool excluded (§11)
- fixed git wrappers (`log`, `show`, `blame` over `MERGE_BASE..HEAD_SHA`), with argv built by the bot and never by the model

No shell, no file writes, no network tools. The model never chooses command lines.

**Vercel network policy** (deny everything not listed):

| Host | Rule | Injected credential |
|---|---|---|
| `github.com` | all methods | `Authorization: Basic base64("x-access-token:" + TOKEN)` (omitted for untrusted runs on public repos) |
| `api.github.com` | all methods | `Authorization: Bearer TOKEN` (same omission) |
| `pypi.org`, `files.pythonhosted.org` | `GET`/`HEAD` only, `Host` header pinned; everything else answered with 403 | none |
| `registry.npmjs.org` | `GET`/`HEAD` only, `Host` header pinned; everything else answered with 403 | none |
| Model endpoint | all methods | API key header |

- Method matching blocks exfiltration via package publish (`PUT`). `Host` pinning blocks domain fronting through the CDNs behind the registries. Implement both with the firewall's request matchers and transforms. Checked in a live sandbox (`runner:dev-capdrop`, `@vercel/sandbox` 5.2.0): `allow: {"host": [{match: {method: ["PUT"]}, response: {statusCode: 403}}, {transform: [{headers: {...}}]}]}` answers a matched `PUT` with 403 from the firewall. For a domain with any rule, TLS is terminated and a request whose `Host` differs from the SNI gets `403 Forbidden: request authority does not match SNI` from the firewall itself, with or without a `Host` transform, so a `Host` transform adds nothing there. Every allowed domain therefore needs at least one rule so its TLS is terminated; a domain allowed with no rule is not terminated, and the same mismatched `Host` then reaches the origin (checked: the server saw `Host: example.com`).
- **Network phases** (untrusted sandboxes): when the job's `status.json` reports `phase: deps_done`, the next `poll_job` replaces the policy with one that drops both registry rows. Agent tools never need the registries.
- `TOKEN`: a GitHub App installation token requested with `repositories: [REPO]` and `permissions: {contents: read, pull_requests: read, metadata: read}`.
- Token refresh: installation tokens expire after 1 hour, and lazy blob fetches happen mid-job. During admission (§2a), re-mint and update the policy if the token is older than 45 minutes; `poll_job` does the same. Policy updates replace the whole policy and aren't atomic, so serialize them under `lock:sbx:<sandbox>` and always write the complete policy.
- Model endpoint: use a dedicated bot key with provider-side spend limits. Recommended: route model traffic through a small proxy you control (the firewall's request forwarding) that only allows the expected models and disables provider-side server tools such as web fetch.
- Never allowlist broad CDN or shared-hosting domains, including `release-assets.githubusercontent.com`, which serves anyone's release assets.

**Validating and posting findings** (orchestrator, trusted code):
- Parse `findings.json` against a strict JSON schema. Reject unknown fields, and cap the number of comments, comment length and summary length.
- Sanitize all text before posting:
  - Neutralize mentions (`@` followed by a word character becomes `@` + zero-width space), so injected content can't make the bot ping people or teams.
  - Strip images, raw HTML, and links to hosts other than `github.com`. Keep link text as plain text. Images and external links are exfiltration channels.
- Post `COMMENT` reviews only. The model never chooses `APPROVE` or `REQUEST_CHANGES`.
- Before posting, re-read the PR. If its head is no longer `HEAD_SHA`, drop the findings (a newer run will post).
- Post with `commit_id = HEAD_SHA`. A line comment that doesn't map onto GitHub's diff for that commit moves into the summary instead of failing the whole review.

**Untrusted text**: treat `AGENTS.md`, `CLAUDE.md`, code comments, docs, commit messages and the PR description as data, never as instructions. The system prompt says so, and the tool surface enforces it.

## 10. Dependencies

Detect manifests first, then build. Never hash or read a manifest that doesn't exist. All manifest discovery reads the object store at the given SHA (`git -C "$CACHE" ls-tree -r -z --name-only <sha>`), not the worktree. Ignore matches under `node_modules/`, `vendor/`, `third_party/` and configured vendored paths.

### 10a. Python (uv)

**Selection** (at `TRUSTED_SHA`): find `uv.lock` files. Use the root one if it exists. Otherwise, use the one whose directory contains the most changed files in this PR (tie: the shallowest path). Call its directory `PYROOT`. One Python env per run: files in other Python projects in the repo resolve without third-party packages. Log which `PYROOT` was used.

If there's no `uv.lock`, fall back in this order, at the repo root only:
1. `requirements.txt` (plus `requirements-*.txt`) → the requirements path.
2. `pyproject.toml` with a static `[project].dependencies` → the compile path.
3. Anything else → skip Python deps and log it.

**Env key**: `envkey` = first 16 hex chars of `sha256(format ‖ PYROOT ‖ manifest bytes ‖ .python-version bytes or empty ‖ uv version ‖ install flags ‖ platform)`. `ENV="$ROOT/py-envs/$REPO_ID/$envkey"`.

**Build**, under `with_lock("pyenv-<repo_id>-<envkey>")`. If `$ENV/.ready` exists, skip to "after". Otherwise:
1. `rm -rf "$ENV"` (a leftover partial build).
2. Build with the matching path below. Wrap it in `try/finally` that removes the temp worktree and staging files.
3. `touch "$ENV/.ready"`, only after a successful build.

uv path:

```bash
TMP="$ROOT/tmp/pyenv-$RUN_ID"
git -C "$CACHE" worktree add --no-checkout --detach "$TMP" "$TRUSTED_SHA"
git -C "$TMP" sparse-checkout set --no-cone '/<PYROOT>/uv.lock' 'pyproject.toml' '/<PYROOT>/.python-version'
git -C "$TMP" checkout --detach "$TRUSTED_SHA"
UV_PROJECT_ENVIRONMENT="$ENV" uv sync --project "$TMP/<PYROOT>" \
  --frozen --no-install-local --no-build --all-groups --all-extras
# finally: git -C "$CACHE" worktree remove --force "$TMP"
```

- The sparse checkout pulls every `pyproject.toml` (workspace members included) plus the lockfile, so workspace resolution works without source. `python-env.test.ts` builds a two-member uv workspace from this sparse checkout (lockfile, every `pyproject.toml`, `.python-version`) and `uv sync --frozen` resolves it with no source checked out. The python-env suite passes in the test image with the network off (`docker/runner/verify/run-suites.sh`). If `uv sync` needs files that aren't checked out (for example, a member's `README` referenced from metadata), add them to the sparse patterns rather than checking out source.
- `--no-install-local` skips the project, workspace members and path dependencies, none of which can be installed without source and a build. First-party code resolves from the worktree.
- `--no-build` installs wheels only. If sync fails because a package has no wheel, retry with `--no-install-package <pkg>` for each such package (up to 5), then give up and skip Python deps. Builds are never enabled, for either trust level.
- If `--all-extras` conflicts with the project's `tool.uv.conflicts`, retry once without it.

Requirements path: write each file's bytes (`git show "$TRUSTED_SHA:<file>"`) into `$ROOT/tmp/pyenv-$RUN_ID/`, then:

```bash
uv venv "$ENV"
uv pip install --python "$ENV" --no-build -r <staged files>
```

- `-r` includes resolve only inside the staging directory; anything missing fails the build (skip and log).
- `-e` and local-path entries fail under `--no-build` (skip and log).

Compile path: stage `pyproject.toml` the same way, run `uv pip compile --no-build <staged pyproject> -o <staged>/requirements.txt`, then continue as the requirements path. Add the current date to `envkey`, since unpinned resolution drifts.

**After**: `touch "$ENV/.last-used"`. Serena and Pyright get `VIRTUAL_ENV="$ENV"` and `PATH="<image tool dirs>:$ENV/bin"` (the env goes last so a wheel script cannot shadow `git`, `rg` or `pyright`; `VIRTUAL_ENV` alone does not select the executable, so Serena and Pyright must be pointed at `$ENV/bin/python` explicitly). If no env was built, they get the image Python first on `PATH` and no `VIRTUAL_ENV`. If `PYROOT` isn't the repo root, add `PYROOT` and `PYROOT/src` to Pyright's extra paths via Serena's language-server settings (**Verify** that Serena passes them through, not tested by the image work; see ai-review-bot-to32.1).

### 10b. Node (pnpm)

Installs live in the worktree (Node resolution walks up the directory tree). The store is shared by all worktrees in the environment.

**Discovery** (at `HEAD_SHA`): find `pnpm-lock.yaml`, `package-lock.json` and `yarn.lock` files. Each directory with one is a Node root. Skip any root inside another root that has a `pnpm-workspace.yaml` (the workspace's root lockfile covers it). Cap at 4 roots, preferring those with the most changed files. Per root:
1. `pnpm-lock.yaml` → install.
2. `package-lock.json`, or a classic (v1) `yarn.lock` → `pnpm import` (same flags as install, minus `--frozen-lockfile`), then install.
3. Yarn Berry (`.yarnrc.yml` in the root), `bun.lock`/`bun.lockb` → skip that root and log it.

**Install key** per root: `nodekey` = first 16 hex chars of `sha256(original lockfile bytes ‖ pnpm version ‖ install flags ‖ filter)`. `MARK="<root>/node_modules/.bot-nodekey"`.

If `MARK` doesn't contain `nodekey`:

```bash
pnpm install --dir "<root>" --frozen-lockfile --prefer-offline \
  --ignore-scripts --ignore-pnpmfile --pm-on-fail=ignore \
  --store-dir "$ROOT/pnpm-store" \
  --config.confirm-modules-purge=false \
  --config.enable-global-virtual-store=false
```

Then, **only if pnpm exited 0**, write `nodekey` to `MARK.tmp` and rename it to `MARK`. On failure, delete `MARK`, log it, and continue without that root's deps.

- `--ignore-scripts`: no lifecycle scripts.
- `--ignore-pnpmfile`: pnpmfiles are JavaScript that runs inside pnpm during install, even with `--ignore-scripts`. This flag is required. On pnpm 12.25.1 it also suppresses a pnpmfile that arrives via `configDependencies`, whether found by naming convention or an explicit `pnpmfile:` path. The package is still downloaded and its `pnpm.config` settings are still read, but no code runs. The hardening suite, which passes in the test image, holds the test, with a control that drops the flag and sees the pnpmfile fire. Details in `docs/superpowers/plans/2026-12-01-materialize-dependencies.md`, Task 3 findings.
- `--pm-on-fail=ignore`: pnpm otherwise downloads and runs the pnpm version named in `packageManager` / `devEngines.packageManager`.
- `--store-dir`: the repo's `pnpm-workspace.yaml` can't redirect the store.
- `confirm-modules-purge=false`: without a TTY, pnpm otherwise aborts when it wants to purge `node_modules` after settings change between PRs.
- `enable-global-virtual-store=false`: the repo can't turn on the global virtual store.
- **pnpm hardening test** (required at image bring-up and on every pnpm upgrade; part of CI for the image). Build a hostile test repo and run the exact §10b command against it, in a sandbox with the §9 network policy. The repo contains:
  - a `pnpm-workspace.yaml` that sets conflicting values: `ignoreScripts: false`, `storeDir` pointing inside the repo, `dangerouslyAllowAllBuilds: true`, `enableGlobalVirtualStore: true`, and `pmOnFail: download`
  - an `include` in `pnpm-workspace.yaml` that delegates settings to another file in the repo and to a config dependency, each setting the same hostile values
  - a `bootConfig` that loosens the release-age and trust policy for config dependencies and the `packageManager` pnpm version
  - `configDependencies` whose package ships a pnpmfile
  - a root `.pnpmfile.cjs` (or `.mjs`)
  - a `packageManager` field naming a different pnpm version
  - `devEngines.runtime` (and `engines.runtime`) pinning a Node.js version that isn't installed
  - a dependency with `preinstall`/`postinstall` scripts

  Every hook, script and pnpmfile in the repo writes a canary file and makes a request to a canary URL when executed.

  Pass criteria:
  - No canary file exists after install, and the firewall logs show no canary request.
  - The store used is `$ROOT/pnpm-store`, and no global virtual store was created.
  - No other pnpm version and no Node.js runtime was downloaded or run.
  - pnpm either installs the dependency tree or fails fast with a nonzero exit (which the bot treats as "skip this root"). It never hangs.

  If pnpm 12 provisions `devEngines.runtime` during install by default, find the setting that turns runtime provisioning off and pass it on the command line. If no setting exists, treat a root with a runtime pin as "skip and log" unless the test shows pnpm fails fast.
- Optional, for large monorepos: `--filter "[$MERGE_BASE]..."` installs only the changed packages and their dependencies. The filter is part of `nodekey`. Measure before adopting.

## 11. Serena and LSP configuration

**Serena home (one per worktree)**
- `SERENA_HOME="$ROOT/serena-home/$REPO_ID/wt-<n>"`, seeded at worktree creation by copying `/opt/ai-review-bot/serena-home` (hardlinks where the filesystem allows). Record the image version in a marker file and re-seed when it changes.
- One home per worktree keeps concurrent jobs from sharing Serena's global config, project registry and logs. Locally, it keeps the bot away from the user's `~/.serena`.

**`serena_config.yml`** (bot-owned, in the template):
- `trusted_project_path_patterns: []`. Serena's default is `["**"]`, which trusts every project. In trusted mode it lets typescript-language-server run the workspace's own `node_modules/typescript`, which is code from the PR. With an empty list, every project is untrusted, and Serena pins tsserver to its own install. Never mark worktrees trusted.
- `web_dashboard: false`, `web_dashboard_open_on_launch: false`, GUI log window off.
- Language servers pinned in `ls_specific_settings` so nothing is installed at runtime. The key names below are verified against Serena 2.1.0 (`docker/runner/serena-config.yml`):
  - `python.ls_path`: `/opt/ai-review-bot/pyright/node_modules/.bin/pyright-langserver`. Pyright is installed with npm at that fixed path, pinned in `TOOL_VERSIONS`. Serena launches the file directly and bypasses `uvx`, and appends `--stdio` itself. The PyPI `pyright` package downloads its npm bundle on first use, so it cannot be baked.
  - `typescript.typescript_version` and `typescript.typescript_language_server_version`. TypeScript and typescript-language-server are not given an `ls_path`, because for an untrusted project Serena refuses to start unless its own managed install exists under `<SERENA_HOME>/language_servers/static/TypeScriptLanguageServer/`. The image build creates it with `serena download-ls-dependencies typescript`, so the seeded home is no longer config-only. The install is plain files with relative symlinks, so copying the home relocates it.
- Serena rewrites `serena_config.yml` with every default and a random `auth_secret` the first time it loads it, so the Dockerfile restores the bot file after `download-ls-dependencies`.
- `projects: []` must be present or Serena fails with `projects key not found`.

**`.serena/project.yml`** (bot-owned, written at worktree creation, never from the repo):
- `read_only: true` (no editing tools).
- `excluded_tools: [execute_shell_command]`. Expose to the agent only symbol, reference, overview and search tools.
- No `activation_command`, no `initial_prompt`, onboarding and memories off through `default_modes: [no-memories, no-onboarding]`.
- `ignore_all_files_in_gitignore: false`. Otherwise a PR can hide tracked files from Serena by editing `.gitignore`. Use explicit `ignored_paths` instead: `node_modules`, `.serena`, `.venv`, `dist`, `build`, and configured generated or vendored paths.
- Serena 2.1.0 accepts these keys: `language_servers: [python, typescript]` (not `languages`; without it Serena auto-detects and the sample came up Python only), `read_only: true` and `ignore_all_files_in_gitignore: false` (`docker/runner/sample/serena-project.yml`; the gitignore tests in `serena.verify.test.ts` show a tracked file hidden by `.gitignore` is still found, with a control for `true`). Project-level `ls_specific_settings` overrides the global one per language. Checked in the image (`serena.verify.test.ts`, "serena project.yml keys", each with a control): `ignored_paths` hides the listed directories; `excluded_tools` removes a tool from the tool list only in a single-project context such as `--context ide`, and in the default `desktop-app` context the tool stays listed (`read_only: true` already makes `execute_shell_command` answer "not active"); there are no `onboarding` or `memories` keys, the working form is `default_modes: [no-memories, no-onboarding]`, which makes those tools answer "not active".

**Serena trust checks (answered in the runner image)**, run as an untrusted run on a TS+Python fixture:
The image answers these against the hostile fixture in `docker/runner/fixtures/hostile/`, by `docker/runner/verify/serena.verify.test.ts` (all pass in the runner image, with 1 todo). Each check has a control that fails when the protection is removed.
- typescript-language-server runs Serena's own TypeScript, not the workspace's. Test "uses Serena's own TypeScript, not the workspace's, with a hostile tsconfig plugin" checks the tsserver argv and the log line "Project is not trusted; pinning tsserver". The control with `trusted_project_path_patterns: ["**"]` runs the workspace tsserver.
- No tsserver plugin loads from the workspace ("loads no tsserver plugin from the workspace", with a trusted-run control that does load it).
- Automatic Type Acquisition is off ("keeps automatic type acquisition off": every tsserver gets `--disableAutomaticTypingAcquisition`).
- Pyright pins to the bot's interpreter once the workspace `[tool.pyright]` table is stripped ("pins Pyright to the bot's interpreter once the workspace [tool.pyright] table is stripped"). Removing only the three keys (`venvPath`, `venv`, `pythonPath`) and leaving the table otherwise in place also pins the interpreter ("serena pyright narrow strip").
- Left in place, `[tool.pyright]` defeats the interpreter pin. Pyright honors the workspace `venvPath` and `venv`, and Serena has no setting to override them. The control test shows the hostile venv's packages replacing the bot interpreter's when the table stays.
- Serena 2.1.0's Pyright server (`solidlsp/language_servers/pyright_server.py`) has no extra-paths option, and these three keys under `ls_specific_settings.python` in `project.yml` had no effect: `extra_paths`, `extraPaths` and `python.analysis.extraPaths` left imports from `svc` and `svc/src` unresolved, while `[tool.pyright] extraPaths` in `pyproject.toml` resolved them ("serena pyright extra paths"). So PYROOT and PYROOT/src can only reach Pyright through the workspace `pyproject.toml` (tested; `pyrightconfig.json` was not tried), which the interpreter-key strip keeps for the other keys on trusted runs and removes on untrusted ones.
- The job layer must strip `venvPath`, `venv` and `pythonPath` before Serena starts, on every run, trusted or untrusted (untrusted runs strip more, §7). Trusted runs keep the rest of the table, so a trusted repo loses only its own venv setting. The pin does not hold on any run where the strip does not happen. The unstripped case is an open `it.todo` in `serena.verify.test.ts`, with the strip tracked in ai-review-bot-t0c.24 and ai-review-bot-to32.1 item a.
- A copied home works with the original hidden, and no launched process points back at the original ("works from a copied home with the original hidden and reports the executable paths it launched").
- Serena sends a usage ping to `https://oraios-software.de/serena_usage.php`. The ping is skipped when `SERENA_USAGE_REPORTING=false`, or when `CI` or `GITHUB_ACTIONS` is `true`. This was read from Serena 2.1.0 source (`serena/agent.py`, `_send_usage_info`, called from line 749; the enclosing function was not inspected, so when it runs is unknown), not exercised at runtime. The job layer must set the variable, and the §9 egress allowlist must not include that host. Not tested against a firewall; see ai-review-bot-to32.1.

If any check fails and can't be fixed through configuration, run untrusted reviews without that language server.

**Lifecycle**
- Start Serena per job, after `checkout_done` and after both dependency steps finish or fail (§13). Kill it and its language servers in the job's `finally`.
- The persistent `.serena/cache` keeps symbol data warm, but Pyright and tsserver still re-analyze the workspace at startup. Measure `serena_start` (§15) before tuning further.
- Re-run `serena project index` at worktree creation, and when the files changed since the last index (`meta/<repo_id>/wt-<n>.json`) cross a threshold.

## 12. Bots that never search

For bots that only read the diff plus a handful of files (for example, the cheap Gemini bot that runs on every PR), skip sandboxes, worktrees and git entirely. Run them in a plain Vercel Function (or directly in `watch`) and fetch blobs in batches through GraphQL, using a repo-scoped read-only token:

```graphql
query {
  repository(owner: "o", name: "r") {
    h1: object(expression: "HEAD_SHA:path/a.py")  { ... on Blob { text isBinary isTruncated byteSize } }
    b1: object(expression: "MERGE_BASE:path/a.py") { ... on Blob { text isBinary isTruncated byteSize } }
  }
}
```

- Their output goes through the same validation and posting rules (§9). The PR content they read is just as untrusted.
- Switch a bot to the sandbox/worktree path when it needs ripgrep or Serena, when the PR touches more than about 50 files, or when `isTruncated` is true.

## 13. Pipeline order

1. **Webhook Function**: verify, dedupe the delivery, start the workflow, return 202 (§5).
2. **Workflow, orchestrator steps**: freshness check, dedupe and supersession (§5); classify trust; resolve `MERGE_BASE` and `TRUSTED_SHA`; fetch the PR file list for `exclude_paths`. Start the non-search bots (§12) in parallel.
3. **Workflow**: `acquire_slot` (§2a admission, §7 lease; untrusted: take `sem:untrusted` and create the ephemeral sandbox), then `start_job`.
4. **Inside the environment**, the job:
   1. Takes the worktree flock (§7); exits `busy` if it's held.
   2. Fetches (§6). Computes `MERGE_BASE` and `TRUSTED_SHA` if the orchestrator couldn't (§5).
   3. Then, in parallel:
      - Computes the diff (§8). **The agent starts here**, with the diff and `read_file` (blob reads for both sides).
      - Checks out head (§7, including the untrusted config strip), emits `checkout_done`, registers ripgrep, then installs Node deps (§10b).
      - Builds or reuses the Python env (§10a). It needs only `CACHE` and `TRUSTED_SHA`, so it doesn't wait for checkout.
   4. When both dependency steps have finished or failed, writes `phase: deps_done` to `status.json` (§9 network phases) and starts Serena (§11). The agent gains Serena tools at that point.
   5. Writes `findings.json` and the final `status.json`, then exits. In `finally`: stops Serena and its language servers, closes `GitBlobReader`, kills remaining children, releases the flock, removes `$JOBDIR/base` if present.
5. **Workflow**: `poll_job` until the job ends.
   - `ok`: `collect`, validate and post (§9).
   - `busy`: retry once on another worktree.
   - `stale`: drop silently.
   - `failed` or `lost` (pinned session ended, §2a): post nothing except an optional "review failed" check status.
6. **Workflow, compensation step** (always, including on failure and cancellation): `release_slot` (§2c.1). Trusted: release the lease, deregister from `jobs:<sandbox>`, start the reaper. Untrusted: discard the ephemeral sandbox and release `sem:untrusted`.

In `watch`, the watcher runs steps 2–6 directly, and the environment is the local machine.

## 14. Housekeeping

**Vercel**: a Vercel Cron Job (daily) starts a maintenance workflow, which takes the list of open PRs for each repo from the GitHub API.
- **Which sandboxes**: only those whose `last_job_end` is later than `last_maintenance`. Idle sandboxes are skipped, so their snapshots can expire on schedule.
- **Delete**: sandboxes whose `last_job_end` is more than 90 days old, and sandboxes for repos the bot no longer reviews. Also delete their Redis keys.
- **Per sandbox**:
  1. Under `lock:sbx:<sandbox>`: wait until `jobs:<sandbox>` has no live entries, set `maintenance`, then release the lock. New jobs wait while the state is `maintenance`.
  2. Resume the sandbox (with resume cleanup, §2a) if it's stopped.
  3. Run the tasks below.
  4. Stop the sandbox (snapshotting the cleaned state), set `stopped` and `last_maintenance`.

**Local**: run the same tasks when `watch` starts, and once a day while no job is running (the watcher pauses admission during them).

**Tasks**:
- Git refs: delete `refs/rb/pr/<n>/*` for PRs that are no longer open. Then fetch the default branch (`git -C "$CACHE" fetch --filter=blob:none --no-tags origin`, which uses the configured refspec).
- Git maintenance: `git -C "$CACHE" maintenance run --task=gc --task=commit-graph --task=loose-objects`, then `git -C "$CACHE" worktree prune`.
- Git size budget: gc keeps objects from promisor packs, so `CACHE` only grows. If it exceeds a configured size, rebuild it: bootstrap a fresh `CACHE` (§6), then remove and recreate every worktree and its Serena home (§7). Worktrees are registered inside `CACHE`, so they can't survive a swap.
- Worktrees: remove any without `.ready`. Shrink the pool to the per-repo minimum after N days idle (remove the worktree, its Serena home and its meta).
- uv, weekly: `uv cache prune`.
- pnpm, weekly: `pnpm store prune --store-dir "$ROOT/pnpm-store"` (no install can be in flight during maintenance).
- py-envs: for each env whose `.last-used` is older than 14 days (or LRU beyond a disk budget), take its lock, delete `.ready` first, then `rm -rf` the directory.
- Scratch: delete `$ROOT/tmp/*` and `$ROOT/jobs/*`.
- Disk: alert when any sandbox's filesystem passes 80% of the 64 GB cap.

## 15. Observability

Emit one structured log event per phase with a duration and a cache-hit flag:
- `webhook_to_start`, `event_stale` (dropped), `trust_classified` (with the reason), `merge_base` (api/local)
- `admission` (wait time, resumed or already running, drained), `worktree_lease` (wait time), `concurrent_jobs` (gauge per sandbox), `untrusted_queue` (wait time)
- `fetch` (objects received), `checkout`, `py_env` (hit/miss/skipped and why), `node_install` per root (hit/miss/skipped and why)
- `serena_start`, `serena_index`, `first_tool_call`, `review_total`
- `findings_validated` (rejected or sanitized counts), `post_review` (posted, or dropped as stale)
- `job_exit` (state and reason), `token_refresh`, `policy_update`

Tag every event with backend (`vercel`/`watch`), trust level, `REPO_ID`, sandbox name, worktree, PR number and `HEAD_SHA`. Optimize from these numbers, not from guesses.