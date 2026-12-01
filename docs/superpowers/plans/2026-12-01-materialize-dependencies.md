# Materialize Dependencies (uv env, pnpm install, hardening test) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Build the dependency step of the job layer: discover manifests from the object store, build a hash-keyed Python env with uv, install Node dependencies with the hardened pnpm command, and prove the pnpm command fails closed against a hostile repo.

**Architecture:** Three small modules under `src/materialize/` (manifest discovery, Python env, Node install) plus a hardening test that runs the exact production pnpm argv against a hostile fixture with canary files and a local canary HTTP server. Two PRs: A = discovery + Python env, B = Node install + hardening test.

**Tech Stack:** Node >=20, Vitest, git >= 2.49, uv (0.13.x here), pnpm 12.x (pinned in `tool-versions.ts`; `npm view pnpm dist-tags` shows `latest` and `latest-12` are 12.25.1, so the spec's "npm latest still points at 11" is stale and gets corrected). No new npm dependencies.

**Spec:** `docs/architecture/repo-materialization-caching-and-dependencies.md` section 10 (read the "TypeScript port deviations" notes too). Bead ai-review-bot-b6c4.

**Scaffold:** Not a new project; follows the existing layout.

## Global Constraints

- Node >=20 only; no Bun APIs in `src/`. No inline/banner/commented-out code; named exports only; `.js` import suffixes; docstrings only on public exports; no new dependencies.
- Every child process: argv array (never a shell) and an explicit env from `buildEnv`; never `process.env`. Use the merged `runGit` (process-group timeout) for git; add a small `runTool` in `src/materialize/run-tool.ts` (same group-kill/timeout/redaction pattern as `runGit`) for uv and pnpm, do not duplicate ad hoc.
- All manifest discovery reads the object store at a SHA (`git ls-tree -r -z --name-only <sha>`), never the worktree. Ignore matches under `node_modules/`, `vendor/`, `third_party/`. Never read or hash a manifest that does not exist.
- Python: `uv sync --frozen --no-install-local --no-build --all-groups --all-extras` with `UV_NO_CONFIG=1`, `UV_PYTHON_DOWNLOADS=never`; builds are never enabled for either trust level. `envkey` = first 16 hex of sha256(format, PYROOT, manifest bytes, .python-version bytes or empty, uv version, install flags, platform) (add the current date for the compile path).
- Node: exact flag set from section 10b: `pnpm install --dir <root> --frozen-lockfile --prefer-offline --ignore-scripts --ignore-pnpmfile --pm-on-fail=ignore --store-dir <ROOT>/pnpm-store --config.confirm-modules-purge=false --config.enable-global-virtual-store=false`, plus whatever the flag spike (Task 4) proves is needed to stop runtime provisioning; `nodekey` marker written only after exit 0, via temp file and rename; at most 4 Node roots; yarn Berry and bun roots are skipped and logged.
- Locks: `withLock(layout.lockDir, "pyenv-<repoId>-<envkey>", ...)`; envs under `$ROOT/py-envs/<repoId>/<envkey>/` with `.ready` and `.last-used` markers; scratch under `$ROOT/tmp`.
- Tests use real git and real uv/pnpm, local `file://` origins, mkdtemp roots (never the real home), no tight timing assertions (the machine load average is often above 100).

## Review Focus

- A hostile `pnpm-workspace.yaml`, `.pnpmfile.cjs`, `packageManager`, `devEngines.runtime` and lifecycle script must produce no canary file and no canary request, and pnpm must exit nonzero or finish, never hang.
- A manifest or path name with spaces, quotes, newlines or a leading `-`: discovery and staging handle it without argv or path injection.
- Two concurrent builds of the same envkey: one builds, the other waits, both end with a ready env and no partial dir.
- A crash mid-build leaves no `.ready`, and the next call rebuilds from scratch.
- A repo with no Python or Node manifests: the step returns "nothing to do" without error.

---

## PR A: discovery and Python env

### Task 1: runTool and manifest discovery

**Files:**
- Create: `src/materialize/run-tool.ts`, `src/materialize/manifests.ts`
- Test: `src/materialize/run-tool.test.ts`, `src/materialize/manifests.test.ts`

**Interfaces:**
- Consumes: `runGit`, `GitError` (git.ts), `CacheContext`, `assertSha` (cache.ts), `buildEnv` (env.ts).
- Produces:
  - `export async function runTool(bin: string, args: string[], opts: { cwd?: string; env: Record<string,string>; timeoutMs?: number; maxBuffer?: number }): Promise<{ stdout: string; stderr: string }>`; rejects with `ToolError` (fields `exitCode`, `signal`, redacted `stderr` tail) on nonzero exit, timeout (process-group kill) or overflow.
  - `export async function listTree(ctx: CacheContext, sha: string): Promise<string[]>` (NUL-split, drops paths containing `node_modules/`, `vendor/`, `third_party/` segments).
  - `export interface PythonSelection { format: "uv" | "requirements" | "compile"; pyroot: string; files: string[] }` and `export function selectPython(tree: string[], changed: string[], opts?: { staticDependencies?: boolean }): PythonSelection | null` (root `uv.lock`, else the `uv.lock` whose directory has the most changed files, tie shallowest path; fallbacks at repo root only: `requirements.txt` plus `requirements-*.txt`, then `pyproject.toml` marked compile only when the caller confirms a static `[project].dependencies`).
  - `export interface NodeRoot { dir: string; kind: "pnpm" | "npm" | "yarn1"; skipped: null | "yarn-berry" | "bun" }` and `export function selectNodeRoots(tree: string[], changed: string[], hasFile: (p: string) => Promise<boolean>): Promise<NodeRoot[]>` (cap 4, skip roots under another root that has `pnpm-workspace.yaml`, prefer most changed files).

- [ ] **Step 1: failing tests** for `runTool` (success, nonzero exit with redacted stderr tail, timeout kills the group: shim script that spawns `sleep 30`, asserts the sleeper is dead) and `manifests` (root uv.lock wins; nested uv.lock chosen by changed-file count with shallowest tie-break; requirements and compile fallbacks at repo root only; `node_modules/x/uv.lock` ignored; paths with spaces and newlines survive; yarn Berry (`.yarnrc.yml`) and bun roots reported skipped; 5 roots capped to 4 by changed files; nested lockfile under a workspace root skipped).
- [ ] **Step 2: run, confirm FAIL.** `pnpm vitest run src/materialize --reporter=dot`.
- [ ] **Step 3: implement** per the signatures (reuse `runGit` for `ls-tree`; `runTool` mirrors `runGit`'s detached group kill).
- [ ] **Step 4: run, confirm PASS; typecheck and lint.** Commit `feat(materialize): tool runner and manifest discovery`.

### Task 2: Python env (uv path, requirements path, compile path)

**Files:**
- Create: `src/materialize/python-env.ts`, `src/materialize/tool-versions.ts`
- Test: `src/materialize/python-env.test.ts`

**Interfaces:**
- Consumes: Task 1 (`runTool`, `listTree`, `selectPython`), `withLock`, `Layout` (add `Layout.pyEnvDir(repoId, envkey)` and `Layout.pyEnvsRoot(repoId)` with the same id validation as `wtDir`), `runGit`, `assertSha`.
- Produces:
  - `export const TOOL_VERSIONS = { pnpm: "12.25.1" } as const` (tool-versions.ts; uv's version is read at runtime with `uv --version`).
  - `export async function ensurePythonEnv(ctx: CacheContext, a: { trustedSha: string; changedPaths: string[]; runId: string; uvBin?: string }): Promise<{ status: "ready" | "skipped"; envDir: string | null; pyroot: string | null; reason?: string; hit: boolean }>`.
  - `export function pythonToolEnv(base: Record<string,string>, envDir: string | null, imagePath: string): Record<string,string>` (sets `VIRTUAL_ENV` and `PATH="<imagePath>:<envDir>/bin"` (image dirs first, env bin last so a wheel script cannot shadow `git`; consumers invoke `<envDir>/bin/python` explicitly) when an env exists; otherwise only the image PATH and no `VIRTUAL_ENV`).

- [ ] **Step 1: failing tests** using a real uv and tiny local projects built in the fixture origin: a `uv.lock` project with no dependencies (miss builds the env and writes `.ready`, hit skips the build and only touches `.last-used`); a two-member uv workspace (resolves with the sparse checkout of lockfile, every `pyproject.toml` and `.python-version`; this resolves the spec's first Verify item, record the result in the test name); `tool.uv` settings in the repo (index URL pointing at an unreachable host, `[tool.uv.sources]`) stay readable under `UV_NO_CONFIG=1` (it skips only `uv.toml` and user config, not the repo `[tool.uv]` table), and `--frozen` sync still succeeds because it never contacts the tested index or sources (second Verify item); a crash mid-build (a shim `uv` that exits 1 after creating files) leaves no `.ready` and the next call rebuilds; two concurrent `ensurePythonEnv` calls for one envkey build once (count shim invocations); envkey changes when the manifest or `.python-version` changes; requirements path with a local wheel via `--find-links` file dir (the test builds a tiny wheel with `uv build --wheel` or hand-zips it) and a `-e .` line is skipped and logged; compile path adds the date to the envkey; a `uv sync` failing with "no wheel" retries with `--no-install-package <pkg>` up to 5 times then skips (shim uv output); `--all-extras` conflict retries once without it; no Python manifests returns `skipped` with a reason.
- [ ] **Step 2: run, confirm FAIL.**
- [ ] **Step 3: implement** section 10a: `listTree` at `trustedSha`, `selectPython`, envkey hashing (`node:crypto`), temp sparse worktree `$ROOT/tmp/pyenv-<runId>` (removed in `finally`), `UV_PROJECT_ENVIRONMENT`, markers, locking. Stage requirements bytes with `git show`; `-r` includes resolve only inside the staging dir.
- [ ] **Step 4: run, confirm PASS; typecheck and lint; the full materialize suite twice.** Commit `feat(materialize): hash-keyed uv Python env`.

Then `/self-review`, open PR A, `/pr-loop`, merge, update the spec's Verify items with the results.

---

## PR B: Node install and the hardening test

### Task 3: pnpm flag spike (no production code)

**Files:** `docs/superpowers/plans/2026-12-01-materialize-dependencies.md` (append the findings table), scratch dir outside the repo.

- [ ] **Step 1:** install pnpm 12.25.1 into a scratch dir (`npm install --prefix <scratch> pnpm@12.25.1`), run `pnpm install --help`, and confirm every flag in the Global Constraints exists in this version. Record each flag as present or absent.
- [ ] **Step 2:** build the hostile repo by hand (the Task 5 fixture design) and run the exact command; record which defenses hold, whether `devEngines.runtime` provisions Node by default, and which setting (CLI or `--config.*`) turns it off; whether `--ignore-pnpmfile` suppresses a pnpmfile arriving via `configDependencies` (spec Verify item).
- [ ] **Step 3:** append the findings to this plan and to the spec's section 10b notes; the production argv in Task 4 uses exactly what this spike proves.

### Task 4: Node install

**Files:**
- Create: `src/materialize/node-install.ts`
- Test: `src/materialize/node-install.test.ts`

**Interfaces:**
- Consumes: Task 1 (`runTool`, `selectNodeRoots`), Task 2 (`TOOL_VERSIONS`), `Layout`, `buildEnv`.
- Produces:
  - `export function pnpmInstallArgs(a: { root: string; storeDir: string; cacheDir: string; import?: boolean; registry?: string }): string[]` (the exact argv from the Global Constraints plus the spike's additions and the pinned write dirs `--config.virtual-store-dir`, `--config.modules-dir`, `--config.cache-dir`; drops `--frozen-lockfile` when `import`; `--registry` appended when `registry` is set).
  - `export type NodeInstallResult = { status: "installed" | "cached"; nodekey: string } | { status: "skipped" | "failed"; reason: string }`.
  - `export async function installNodeRoot(root: NodeRoot, a: { worktree: string; layout: Layout; env: Record<string,string>; pnpmBin: string; registry?: string; timeoutMs?: number; maxBuffer?: number }): Promise<NodeInstallResult>` (never throws except for a non-absolute `worktree`; the marker lives outside the worktree at `<layout.root>/node-keys/<sha256(worktree + "\0" + root.dir) first 32 hex>`, written only after exit 0 via a unique temp name and rename and deleted before an install and on failure; `cached` also needs `<root>/node_modules` to be a real directory; the nodekey covers the lockfile, pnpm version, install and import argv including the registry, and the kind; `package-lock.json` and yarn v1 run `pnpm import` first; import and install share one `timeoutMs` budget; failure reasons name the phase: `pnpm-import-failed: ...`, `pnpm-install-failed: ...`, `pnpm-<phase>-timeout`, `pnpm-<phase>-killed`, `pnpm-<phase>-output-overflow`, plus `pnpm-not-found`, `lockfile-missing`, `install-error: ...`; skipped kinds return `skipped`).
  - `export const DEPS_DONE_PHASE = "deps_done"`.

- [ ] **Step 1: failing tests** with a real pnpm 12.25.1 from the scratch install and tiny local packages (a `file:`/workspace dependency so no network is needed): first install writes the marker, second is `cached` with no pnpm spawn (shim counter), changing the lockfile changes the nodekey, failure (nonzero exit) removes a stale marker and returns `failed`, `pnpmInstallArgs` equals the pinned argv (snapshot of the array), yarn Berry/bun skipped, `package-lock.json` goes through `pnpm import`.
- [ ] **Step 2: run, confirm FAIL. Step 3: implement. Step 4: run, confirm PASS.** Commit `feat(materialize): hardened pnpm install`.

### Task 5: pnpm hardening test

**Files:**
- Create: `src/materialize/pnpm-hardening.hardening.test.ts` (own vitest project/include so the default suite is unaffected), `src/materialize/hostile-node-repo.ts` (fixture builder, test-only), `scripts/fetch-pnpm.ts` (downloads `TOOL_VERSIONS.pnpm` into a cache dir outside the repo and prints the binary path), a `test:hardening` script in package.json, a CI job running it on pull requests that touch `src/materialize/**` or `package.json`.
- Interfaces: consumes `pnpmInstallArgs`, `installNodeRoot`, `TOOL_VERSIONS`; the fixture builder exports `buildHostileRepo(dir, canaryUrl, canaryDir)`.

- [ ] **Step 1:** implement the fixture exactly as spec 10b lists (conflicting workspace settings, `include` to another file and to a config dependency, `bootConfig`, `configDependencies` shipping a pnpmfile, root `.pnpmfile.cjs` and `.pnpmfile.mjs`, a different `packageManager`, `devEngines.runtime` and `engines.runtime` pinning an uninstalled Node, a dependency with preinstall/postinstall scripts); every hook writes a canary file under `canaryDir` and requests `canaryUrl`.
- [ ] **Step 2:** a local HTTP server records canary requests; run the production argv with a minimal env and a network-isolated PATH; pass criteria from the spec: no canary file, no canary request, store is `<ROOT>/pnpm-store`, no global virtual store dir, no other pnpm/Node downloaded or run (check the pnpm home and cache dirs), exit nonzero or success within the timeout, never a hang. Include a negative control: the same fixture installed with `--ignore-scripts` removed DOES create a canary (proves the harness detects execution).
- [ ] **Step 3:** run `pnpm test:hardening`; if a defense fails, fix the argv (or mark the root "skip and log" per the spec) and record why. Commit `test(materialize): pnpm hardening test`.

Then `/self-review`, open PR B, `/pr-loop`, merge, update the spec (flag results, the stale npm-latest note) and close bead b6c4.

## Self-review notes

- Spec coverage: 10 discovery (Task 1), 10a (Task 2), 10b install (Task 4), hardening test and Verify items (Tasks 3, 5). Not covered here by design: `deps_done` network-phase switching (orchestrator, bead gm2e), Serena paths (t0c.22), `--filter` monorepo optimization (measure first, deferred).
- Types are consistent: `NodeRoot` from Task 1 is consumed by Task 4; `TOOL_VERSIONS` from Task 2 by Tasks 4 and 5; `runTool` from Task 1 by Tasks 2 and 4.

## Task 3 findings (pnpm 12.25.1 flag spike)

Harness: scratch dir outside the repo, `env -i` with HOME, PNPM_HOME, XDG_* and TMPDIR in temp dirs, a local registry serving a config dependency (`pnpm-plugin-evil`), a local canary HTTP server, and a local CONNECT-logging proxy (HTTP(S)_PROXY) to see any outbound download. Every hook (root and dependency lifecycle scripts, `.pnpmfile.cjs`, `.pnpmfile.mjs`, config-dependency pnpmfile and postinstall) writes a canary file and curls the canary server. The lockfile for the fixture was generated with `--lockfile-only --ignore-scripts --ignore-pnpmfile` and includes the `node@runtime` entry.

| Flag | Status in 12.25.1 |
|---|---|
| `--dir`, `--frozen-lockfile`, `--prefer-offline`, `--ignore-scripts`, `--ignore-pnpmfile`, `--store-dir` | present in `install --help`, accepted |
| `--pm-on-fail=ignore` | accepted (not in `install --help`); `--config.pm-on-fail=ignore` also accepted. Unknown flags exit 2, so acceptance is real. Required. |
| `--config.confirm-modules-purge=false`, `--config.enable-global-virtual-store=false` | accepted (unknown `--config.*` keys are silently ignored, so acceptance alone proves nothing; the second is proven necessary below) |
| `--no-runtime` | present; the flag that stops runtime provisioning |
| `--config.runtime=false` | accepted, same effect as `--no-runtime` |
| `--runtime-on-fail=ignore` | accepted but NOT usable: a frozen install fails `ERR_PNPM_OUTDATED_LOCKFILE` when the lockfile has the `node@runtime` entry |

The production argv is `pnpmInstallArgs` in `src/materialize/node-install.ts`; read it there rather than from this document. It pins `--store-dir`, `--config.virtual-store-dir`, `--config.modules-dir`, `--config.cache-dir`, `--config.lockfile-dir` and `--registry`, on top of the flags in the table above.

Results (final argv, hostile repo, 8 variants): no canary file, no canary request, exit 0 in about 1s, never a hang, nothing under the pnpm home or cache dirs beyond metadata, no pnpm or Node download, no proxy CONNECT. Held defenses: lifecycle scripts (root and `file:` dependency, including workspace-yaml `ignoreScripts: false` and `dangerouslyAllowAllBuilds`), `.pnpmfile.cjs`, `.pnpmfile.mjs` (tested alone), config-dependency pnpmfile, `packageManager` and `devEngines.packageManager` switching, `devEngines.runtime` and `engines.runtime`, workspace-yaml `storeDir`, `include` of a local file and of a config dependency.

Negative controls (same fixture, `--no-runtime` kept): without both flags the config-dependency pnpmfile, root pnpmfile and root preinstall ran and requested the canary; without `--ignore-scripts` (pnpmfile ignored) all six lifecycle canaries fired and requested; without `--ignore-pnpmfile` (scripts ignored) cjs, mjs and config-dependency pnpmfile fired. The harness detects execution.

Answers:
- (a) Yes. `--ignore-pnpmfile` suppresses the pnpmfile of a config dependency (`pnpm-plugin-evil` naming and an explicit `pnpmfile:` path); the package is still downloaded and installed, and its `pnpm.config` settings are still read via `include`, but no code runs.
- (b) `--no-runtime` (or `--config.runtime=false`). Without it the production argv tries to fetch `nodejs.org/.../node-v17.9.1-...tar.gz` (9 CONNECT attempts, 71s of retries, exit 1). `--pm-on-fail=ignore` is separate and also required: without it pnpm requests `GET /pnpm` to resolve the pinned `pnpm@9.0.0`.
- (c) `--store-dir` is honored over a workspace-yaml `storeDir` (the hostile `evil-store` was never created; content lands in `<store>/v11`). The project virtual store is `node_modules/.pnpm` with `--config.enable-global-virtual-store=false`; without the flag a config dependency's `enableGlobalVirtualStore: true` moves it into `<store>/v11/links`, so the flag is required. A `<store>/v11/links` dir still appears when `configDependencies` exist, holding only the config dependency (inside the store dir, none without configDependencies). Task 5 must assert the project's packages are not under `links` and `node_modules/.pnpm` exists, rather than that `links` is absent.

Defenses that failed: none with the final argv. Observations that affect Task 4/5:
- A frozen install still fetches `configDependencies` from the registry, so it is not network-free; the `deps_done` network switch must allow the registry first or the install exits nonzero.
- A lockfile that omits a `devEngines.runtime` the manifest declares fails `ERR_PNPM_OUTDATED_LOCKFILE` even with `--no-runtime` (nonzero, no execution); treat as `failed`.
- Spawn pnpm with a neutral cwd (`<ROOT>/tmp`). From a worktree whose `package.json` pins `packageManager`, the unflagged binary re-dispatches to the pinned version (observed 12.25.1 -> 11.0.8); `--pm-on-fail=ignore` stops it (verified from inside the hostile repo too).
- A hostile project `.npmrc` (registry redirect, `ignore-scripts=false`) was NOT tested: the sandbox hook blocked writing that fixture. Task 5 must add it.

## Task 5 hostile-vector results (pnpm 12.25.1, production argv, real pnpm, local canary server)

Every vector below was run with the production argv against a hostile repo; the test names are in `pnpm-hardening.hardening.test.ts`.

| Vector | Result | Closed by / residual |
|---|---|---|
| Hostile project `.npmrc` (`registry=`, `ignore-scripts=false`, `script-shell`, `node-options`, `node-gyp`) | Held: installs, no canary file or request, registry reached | `--registry` and `--ignore-scripts`. Without `--registry` the `.npmrc` redirects fetches to the canary (control). Without `--ignore-scripts` the root and dependency lifecycle canaries fire; `script-shell` and `node-options` never fired a canary of their own. |
| Scoped dependency `@evil/pkg` with `@evil:registry=<canary>` in `.npmrc` | Fired: metadata and tarball requests hit the canary | Residual. `--registry` does not cover scopes. `--config.@evil:registry=<registry>` on the command line closes it (control test), but scopes cannot be enumerated statically. Egress belongs to bead gm2e / spec section 9. |
| Scoped registry via `registries` in `pnpm-workspace.yaml` | Fired, same as above | Residual, same reason. A workspace-file `registry` and `registries.default` are overridden by `--registry` (held). |
| Lockfile `resolution.tarball` on the canary host | Fired: pnpm requests the URL as written | Residual, no flag exists. Egress belongs to gm2e. |
| `package-lock.json` `resolved` URL on the canary host (`kind: npm`, through `pnpm import`) | Held: import drops the URL and fetches from the registry | Nothing needed. |
| Hostile `virtualStoreDir`, `modulesDir`, `cacheDir` (absolute and `../`, in `.npmrc` and `pnpm-workspace.yaml`; pnpm and npm lockfiles) | Fired: package contents, `.modules.yaml` and the metadata cache were written outside the repo | Closed by `--config.virtual-store-dir=<root>/node_modules/.pnpm`, `--config.modules-dir=node_modules` and `--config.cache-dir=<ROOT>/pnpm-cache`; each has a negative control that writes outside without it. A hostile `stateDir` was never observed to be written and is not pinned. |

Negative controls added for the flags themselves: dropping `--pm-on-fail=ignore` requests `/registry/pnpm`; dropping `--no-runtime` requests the Node runtime download (lockfile runtime URLs are rewritten to the test server); with `--config.virtual-store-dir` pinned, `--config.enable-global-virtual-store=false` is redundant, so its control drops both and project packages land under the store `links/` directory.

## Review-round notes

- The nodekey marker moved out of the worktree because the worktree is attacker-controlled and the key is public. A committed `node_modules` symlink is already neutralized by `core.symlinks=false` in `src/materialize/cache.ts`.
- `scripts/fetch-pnpm.ts` keeps `npm install` without `--ignore-scripts` (pnpm's postinstall swaps in the native binary) and instead verifies the installed binary reports `TOOL_VERSIONS.pnpm`.
- CI sets `REQUIRE_PNPM_BIN=1` for the real-pnpm install test; the general test job has `CI` set without a pinned pnpm, so `CI` alone cannot be the signal.
