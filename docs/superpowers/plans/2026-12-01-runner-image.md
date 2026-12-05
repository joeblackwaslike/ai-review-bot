# Runner Image Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

Where a task body differs from the Findings or the code, the Findings and the code are authoritative.

**Goal:** Build the pinned `runner` Linux image, prove its tools and Serena setup work offline in CI, push it to Vercel Container Registry and boot a real sandbox from it.

**Architecture:** One multi-stage Dockerfile on `joeblackwaslike/debian:trixie` with a `runner` target (ships) and a `test` target (adds this repo, never ships). Versions live in `src/materialize/tool-versions.ts` and reach the Dockerfile as build args from a small tested function. Verification is host-driven vitest files that run the image with `docker run --network none`, plus a script that runs the existing suites inside the `test` target.

**Tech Stack:** Docker buildx, TypeScript, vitest, Bun (scripts), pnpm 12.25.1, uv, Serena, Vercel CLI and `@vercel/sandbox` (throwaway script only).

**Spec:** `docs/superpowers/specs/2026-12-01-runner-image-design.md` (source spec: `docs/architecture/repo-materialization-caching-and-dependencies.md` sections 4, 10, 11).

**Scaffold:** none. This extends an existing project; it is not a new one.

## Global Constraints

- Image is `linux/amd64`, built from `joeblackwaslike/debian@sha256:<digest>` recorded in `TOOL_VERSIONS`; the `trixie` tag is never used in `FROM`.
- Every tool is pinned to an exact version in `TOOL_VERSIONS`; the Dockerfile repeats no number. apt reads a dated snapshot.debian.org snapshot. CPython is pinned to exact patch releases (3.11, 3.12, 3.13).
- git is 2.49 or newer. Trixie ships 2.47.3 and `trixie-backports` has no git package, so git is built from a pinned, sha256-checked source tarball in a builder stage.
- Nothing is fetched from the network after the image is built. Every verification runs with `--network none`.
- Everything under `/opt/ai-review-bot` is root-owned, world-readable, not world-writable.
- Vercel runs no `ENTRYPOINT` or `CMD`; do not rely on either.
- Never weaken a pnpm flag to make a test pass. `trusted_project_path_patterns: []` in the Serena config, always.
- The `runner` target never contains this repo or vitest. Only `runner` goes to VCR.
- VCR is the only registry. CI does not push.
- Code style: named exports only, `.js` import suffixes, no inline or banner comments, docstrings only on public exports. `pnpm lint`, `pnpm typecheck` and `pnpm test` stay green.

## Review Focus

- Docker not running or the image missing: the verify tests fail loudly with the reason, never skip or pass.
- `--network none` not actually isolating (a runner with a different default): a control test proves an outbound `git ls-remote` fails inside the container.
- An arm64 image slipping through on Apple Silicon: tests assert the image architecture is `amd64`.
- A stale local tag verified instead of the fresh build: tests take the image from `RUNNER_IMAGE` and CI builds a unique tag per run.
- A pin missing or empty: `runnerBuildArgs` throws naming the pin, so a build never runs with a blank version.

## File Structure

- `src/materialize/tool-versions.ts`: grows to hold every pin.
- `src/runner-image/build-args.ts` and `.test.ts`: turns `TOOL_VERSIONS` into `--build-arg` pairs. Typechecked and unit-tested.
- `docker/runner/Dockerfile`, `docker/runner/build.ts`: the image and its thin build CLI.
- `docker/runner/serena-config.yml`: the bot-owned Serena config copied into the Serena home.
- `docker/runner/sample/`, `docker/runner/fixtures/hostile/`: the Python and TypeScript sample project and the hostile fixture.
- `docker/runner/verify/`: `docker.ts` helper, `tools.verify.test.ts`, `serena.verify.test.ts`, `run-suites.sh`.
- `vitest.runner.config.ts`, `package.json` scripts, `tsconfig.json` include, `.github/workflows/ci.yml` job.

---

### Task 1: Pins and build args

**Files:**
- Modify: `src/materialize/tool-versions.ts`, `tsconfig.json` (add `docker/runner/build.ts` and `docker/runner/verify/**/*.ts` to `include`)
- Create: `src/runner-image/build-args.ts`, `src/runner-image/build-args.test.ts`, `docker/runner/build.ts`

**Interfaces:**
- Produces: `export interface ToolVersions`; `export function runnerBuildArgs(versions?: ToolVersions): string[]` returning flat `["--build-arg", "NAME=value", ...]` with one pair per pin, names upper snake case (`GIT_VERSION`, `GIT_SHA256`, `RIPGREP_VERSION`, `COREUTILS_VERSION`, `UV_VERSION`, `UV_SHA256`, `NODE_VERSION`, `NODE_SHA256`, `PNPM_VERSION`, `PYTHON_3_11`, `PYTHON_3_12`, `PYTHON_3_13`, `SERENA_VERSION`, `PYRIGHT_VERSION`, `TYPESCRIPT_VERSION`, `TYPESCRIPT_LANGUAGE_SERVER_VERSION`, `BASE_DIGEST`, `DEBIAN_SNAPSHOT`). `TOOL_VERSIONS.pnpm` stays a string so `scripts/fetch-pnpm.ts` is unchanged.
- `docker/runner/build.ts` CLI: `bun docker/runner/build.ts <runner|test> [--tag <name>]` runs `docker buildx build --platform linux/amd64 --load --target <target> --tag <name> <runnerBuildArgs()> -f docker/runner/Dockerfile .`

- [ ] **Step 1: Resolve the pins.** Record each value in `TOOL_VERSIONS`, and the command that produced it in the Findings section at the end of this plan: base digest (`docker buildx imagetools inspect joeblackwaslike/debian:trixie`), a snapshot.debian.org timestamp, git (the latest upstream 2.49+ tarball URL and its sha256; `apt-cache policy -t trixie-backports git` shows backports has none), ripgrep and coreutils versions at the snapshot, uv (`gh release view -R astral-sh/uv`), Node LTS (`https://nodejs.org/dist/index.json`), CPython patches (`uv python list --only-downloads`), Serena (`gh release list -R oraios/serena`), and the Pyright, TypeScript and typescript-language-server versions Serena's pinned release expects.
- [ ] **Step 2: Write the failing tests** in `src/runner-image/build-args.test.ts`: `emits a build arg for every pin in TOOL_VERSIONS` (every leaf of `TOOL_VERSIONS` appears once as `NAME=value`), `throws naming the pin when a pin is an empty string`.
- [ ] **Step 3: Run** `pnpm test src/runner-image/build-args.test.ts`. Expected: FAIL, `runnerBuildArgs` not defined.
- [ ] **Step 4: Implement** `runnerBuildArgs` in `src/runner-image/build-args.ts`, and `docker/runner/build.ts`.
- [ ] **Step 5: Run** `pnpm test src/runner-image/build-args.test.ts && pnpm typecheck && pnpm lint`. Expected: PASS, exit 0.
- [ ] **Step 6: Commit** `feat(runner-image): pin tool versions and generate build args`.

### Task 2: The `runner` target

**Files:**
- Create: `docker/runner/Dockerfile`, `docker/runner/verify/docker.ts`, `docker/runner/verify/tools.verify.test.ts`, `vitest.runner.config.ts`
- Modify: `package.json` (scripts `runner:build` = `bun docker/runner/build.ts runner`, `test:runner` = `vitest run -c vitest.runner.config.ts`), `vitest.config.ts` (exclude `docker/**`)

**Interfaces:**
- Consumes: `runnerBuildArgs` (Task 1).
- Produces: `export async function runDocker(image: string, args: string[], options?: { network?: "none" | "default"; mounts?: string[]; env?: Record<string, string> }): Promise<{ stdout: string; stderr: string; exitCode: number }>` in `docker/runner/verify/docker.ts`; it always passes `--rm --platform linux/amd64` and defaults to `--network none`, and throws a clear error when the `docker` command is missing or the daemon is down. `RUNNER_IMAGE` (env var) names the image under test.

- [ ] **Step 1: Write the failing tests** in `tools.verify.test.ts`: `image architecture is amd64` (via `docker image inspect`), `reports each pinned tool version` (git, rg, pnpm, uv, node, `timeout`, and each CPython under `/opt/ai-review-bot/python`, compared with `TOOL_VERSIONS`), `bash resolves at /bin/bash`, `opt tree is root-owned and not world-writable`, `harness sanity check: verify runs have no network` (`git ls-remote https://github.com/git/git` exits non-zero), `has no ENTRYPOINT dependency` (a command runs with no entrypoint set).
- [ ] **Step 2: Run** `RUNNER_IMAGE=runner:dev pnpm test:runner`. Expected: FAIL, image missing, with the explanatory error.
- [ ] **Step 3: Write the Dockerfile** `runner` target: `FROM joeblackwaslike/debian@${BASE_DIGEST}` (the digest value carries its own `sha256:` prefix), apt via the dated snapshot, a git builder stage, ripgrep and coreutils at exact versions, uv, pnpm, Node, CPython into `/opt/ai-review-bot/python`, permissions per Global Constraints. No `ENV` for the spec's base environment.
- [ ] **Step 4: Build and run** `pnpm runner:build --tag runner:dev` then `RUNNER_IMAGE=runner:dev pnpm test:runner`. Expected: PASS.
- [ ] **Step 5: Commit** `feat(runner-image): runner target with pinned tools`.

### Task 3: Serena install and home (spike, then build)

**Files:**
- Create: `docker/runner/serena-config.yml`, `docker/runner/sample/` (a small Python package and a small TypeScript module, each with one function whose name the tests know); extend `docker/runner/Dockerfile` (Serena stage and home build)
- Test: add cases to `docker/runner/verify/tools.verify.test.ts`

**Interfaces:**
- Consumes: `runDocker`, `RUNNER_IMAGE`, pins from Task 1.
- Produces: `/opt/ai-review-bot/serena` (Serena in its own uv environment), `/opt/ai-review-bot/serena-home` (config plus language servers), Pyright at `/opt/ai-review-bot/pyright` (the TypeScript language server lives in the Serena home). Task 5 consumes the exact Serena launch command and the language-server path setting names, which this task records in a Findings section at the end of this task.

- [ ] **Step 1: Spike.** In a throwaway container from `runner:dev` with network on, install the pinned Serena and answer: the headless launch command and a way to do a symbol lookup from the command line, the key names for `trusted_project_path_patterns`, `web_dashboard`, `ls_specific_settings` and the language-server path settings, and whether Pyright can be launched from a fixed path instead of `uvx`. Write the answers into this task's Findings section. If Serena cannot be pointed at fixed language-server paths, stop and report, because the offline design depends on it.
- [ ] **Step 2: Write the failing tests:** `serena home holds the bot config with an empty trusted_project_path_patterns`, `serena home has the pinned language servers at fixed paths`, `serena launches with an empty uv cache and no network`.
- [ ] **Step 3: Run** them. Expected: FAIL.
- [ ] **Step 4: Implement** the Dockerfile Serena stage and the home build (`serena download-ls-dependencies typescript` with the network on at build time, versions pinned in `ls_specific_settings`), and `serena-config.yml` from spec section 11.
- [ ] **Step 5: Rebuild and run** `RUNNER_IMAGE=runner:dev pnpm test:runner`. Expected: PASS.
- [ ] **Step 6: Commit** `feat(runner-image): install Serena and pre-build its home`.

### Task 4: The `test` target and existing suites

**Files:**
- Modify: `docker/runner/Dockerfile` (add `test` target `FROM runner`)
- Create: `docker/runner/verify/run-suites.sh`

**Interfaces:**
- Consumes: the `runner` target.
- Produces: `docker/runner/verify/run-suites.sh <test-image>` runs, with `--network none` and `PNPM_BIN` set to the image's pnpm: `pnpm test:hardening`, `pnpm test src/materialize/node-install.test.ts` with `REQUIRE_PNPM_BIN=1`, and `pnpm test src/materialize/python-env.test.ts`. Exits non-zero if any fails.

- [ ] **Step 1: Add the `test` target:** copy the repo, run `pnpm install --frozen-lockfile` while the network is on.
- [ ] **Step 2: Run** `bun docker/runner/build.ts test --tag runner-test:dev && docker/runner/verify/run-suites.sh runner-test:dev`. Expected: all three suites pass offline. If a suite needs the network, report which test and why; do not skip it.
- [ ] **Step 3: Confirm the control:** edit nothing, run the script with a deliberately bad `PNPM_BIN` path and confirm it exits non-zero.
- [ ] **Step 4: Commit** `feat(runner-image): test target and offline suite runner`.

### Task 5: Serena checks with controls

**Files:**
- Create: `docker/runner/fixtures/hostile/` (a `tsconfig.json` with a language-service plugin, a `pyproject.toml` with `[tool.pyright]` setting `venvPath` and `pythonPath`, a `.gitignore` hiding a tracked file), `docker/runner/verify/serena.verify.test.ts`

**Interfaces:**
- Consumes: the Serena launch command and setting names from Task 3's Findings, `runDocker`, `RUNNER_IMAGE`.
- Produces: tests that run Serena inside the image with the job layer's real environment (from `src/materialize/env.ts`: per-root `UV_CACHE_DIR`, explicit `HOME`) and an empty cache directory.

- [ ] **Step 1: Write the failing tests:** `finds a symbol in the Python sample offline`, `finds a symbol in the TypeScript sample offline`, `uses Serena's own TypeScript, not the workspace's, with a hostile tsconfig plugin`, `loads no tsserver plugin from the workspace`, `keeps automatic type acquisition off`, `pins Pyright to the bot's interpreter despite [tool.pyright]`, `sees a tracked file that .gitignore hides`, `works from a copied home with the original hidden and reports the executable paths it launched`, and one control per trust check that removes the protection and expects the check to fail.
- [ ] **Step 2: Run** `RUNNER_IMAGE=runner:dev pnpm test:runner`. Expected: FAIL.
- [ ] **Step 3: Implement** the fixtures and the assertions. Where a trust check cannot be observed from outside Serena, mark that single test `todo` with the reason, and record it in the Task 7 bead; do not report it as passing.
- [ ] **Step 4: Run again.** Expected: PASS except any recorded `todo`.
- [ ] **Step 5: Commit** `test(runner-image): verify Serena trust checks offline`.

### Task 6: CI job

**Files:**
- Modify: `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: `pnpm runner:build`, `pnpm test:runner`, `run-suites.sh`.
- Produces: job `runner-image`, run on pull requests, path-filtered by the same `git diff` step as `pnpm-hardening` (see `ci.yml` for the exact list).

- [ ] **Step 1: Add the job:** checkout with `fetch-depth: 0`, change detection, `./.github/actions/setup`, `docker/setup-buildx-action`, build both targets with a unique tag `runner:${{ github.run_id }}`, run `RUNNER_IMAGE=runner:${{ github.run_id }} pnpm test:runner`, then `run-suites.sh runner-test:${{ github.run_id }}`. Layer caching is the builder's choice (`type=gha`).
- [ ] **Step 2: Validate** with `actionlint` if installed, and push the branch to see the job run. Expected: green, with every verify test listed.
- [ ] **Step 3: Commit** `ci: build and verify the runner image`.

### Task 7: Docs and beads

**Files:**
- Modify: `docs/architecture/repo-materialization-caching-and-dependencies.md` (section 4: Debian base, pins from `TOOL_VERSIONS`; Verify items answered locally get their answers; link the Findings)

- [ ] **Step 1: Update the source spec** per above; every item marked Verify that this bead answered gets its answer in place.
- [ ] **Step 2: Create one bead** for the sandbox-only Verify items (TLS behind header injection per client, sandbox vCPU and memory limits, the 24-hour session cap, the Python Workflow SDK question, firewall policy syntax, which user commands run as), as a child of ai-review-bot-to32, each with the test to run and the bead it blocks (gm2e or q8gu). Add any `todo` Serena check from Task 5 here too.
- [ ] **Step 3: Commit** `docs: record runner image answers and sandbox-only verify items`.

### Task 8: Push to VCR and boot a sandbox

**Files:** none in the repo, unless the CLI check shows `build.ts` needs a `--push` mode.

- [ ] **Step 1: Look up VCR's optimization limits** in Vercel's docs, record the built image's size (`docker image inspect runner:dev --format '{{.Size}}'`), and trim if it is near the limit (fewer CPython versions, no build caches, no docs or test data).
- [ ] **Step 2: Check the CLI.** Run `vercel vcr build --help` and `vercel sandbox --help`. If `vcr build` accepts build args and `--target`, use `vercel vcr build docker . runner:<tag> --push`; otherwise build with buildx and push with the registry credentials the docs describe.
- [ ] **Step 3: Wait for status Ready** in `vercel vcr ls` / `vercel vcr inspect`. If it reports Unoptimized or Error, fix the cause and push again.
- [ ] **Step 4: Boot a sandbox** from the pushed digest with the CLI, or with a throwaway script outside the repo that calls `Sandbox.create({ image })`, and run `git --version`, `rg --version`, `pnpm --version`, `uv --version`. Expected: the four pinned versions.
- [ ] **Step 5: Close** bead ai-review-bot-t5ef with the digest in the reason, and add a note to ai-review-bot-to32.

## Findings

### Task 1: pins (resolved 2026-12-01)

| Pin | Value | Command and result |
|---|---|---|
| Base digest (index) | `sha256:f15486ca8bf38bda35713e6e166384d121a23f0215947793e49d595ccc04362b` | `docker buildx imagetools inspect joeblackwaslike/debian:trixie` (amd64 manifest `sha256:125e6473...`, arm64 `sha256:7c0fcb38...`). The index digest is pinned. |
| Debian snapshot | `20261130T210532Z` | `curl -s 'https://snapshot.debian.org/archive/debian/?year=2026&month=11'`, newest timestamp on 2026-11-30. `apt-get update` against `http://snapshot.debian.org/archive/debian/20261130T210532Z trixie main` succeeded in the pinned base (needs `Acquire::Check-Valid-Until=false`). |
| ripgrep | `14.1.1-1+b4` | `apt-cache policy ripgrep` in the base with the snapshot source. |
| coreutils | `9.7-3` | `apt-cache policy coreutils` (same as installed in the base). |
| git | `2.56.1`, sha256 `f0b0bf89264b9bd2e1c640363e7529643989da76281600473c50745cd34a607f` | Trixie ships `1:2.47.3-0+deb13u1`. `apt-cache policy -t trixie-backports git` with the snapshot backports source (`apt-get update` ok, 321 kB Packages) returned `Candidate: (none)`: backports has no git package, so the tarball path applies. Newest tarball from `curl -s https://mirrors.edge.kernel.org/pub/software/scm/git/` is 2.56.1; sha256 computed with `curl -sL .../git-2.56.1.tar.xz \| shasum -a 256` and equals the entry in `sha256sums.asc` on the same mirror. |
| uv | `0.13.12` | `gh release view -R astral-sh/uv --json tagName -q .tagName` |
| Node | `26.14.0` (LTS "Lithium") | `curl -s https://nodejs.org/dist/index.json \| jq` first entry with `lts != false` |
| CPython | 3.11.18, 3.12.16, 3.13.18 | `uv python list --only-downloads --all-platforms --all-arches \| grep linux-x86_64-gnu`. Without `--all-arches` the host (arm64) list hides x86_64 entries. |
| Serena | `2.1.0` | `gh release list -R oraios/serena --limit 5`; v2.1.0 is Latest (2026-10-19). `requires-python = ">=3.11, <3.15"`. |
| Pyright | `1.1.403` | `src/solidlsp/language_servers/pyright_server.py` at tag v2.1.0: `PYRIGHT_VERSION = "1.1.403"` (npm latest is 1.1.414). |
| TypeScript | `5.9.3` | `typescript_language_server.py` at v2.1.0: `DEFAULT_TYPESCRIPT_VERSION = "5.9.3"` (npm latest is 7.0.2). |
| typescript-language-server | `5.1.3` | same file: `DEFAULT_TYPESCRIPT_LANGUAGE_SERVER_VERSION = "5.1.3"` (npm latest is 6.1.0). |

Notes for later tasks: the Serena pins come from the Serena source, not npm latest, so the image matches what Serena expects.

### Task 3: Serena spike (resolved 2026-12-01, serena-agent 2.1.0)

Observed in a throwaway `runner:dev` container, then confirmed in the built image.

- `uv venv --python <3.12 patch> /opt/ai-review-bot/serena && uv pip install serena-agent==2.1.0` installs Serena (PyPI package `serena-agent`; console scripts `serena`, `serena-agent`, `serena-hooks`). Launch binary: `/opt/ai-review-bot/serena/bin/serena`.
- `serena start-mcp-server --project <project dir> --agent-interface tools` launches it headless and speaks MCP over stdio. The default agent interface is `repl`, which exposes only `initial_instructions` and `serena_repl`, so `--agent-interface tools` is required to get `find_symbol` and the rest. Other options: `--context` (default `desktop-app`), `--mode`, `--language-backend`, `--enable-web-dashboard BOOLEAN`, `--open-web-dashboard BOOLEAN`, `--enable-gui-log-window BOOLEAN`, `--project-from-cwd`. The `--project-file` option is deprecated.
- There is no `serena` subcommand that runs one tool (`serena tools` only has `list` and `description`). `docker/runner/verify/serena_call.py` starts the MCP server through the `mcp` client already installed in Serena's venv and calls one tool: `/opt/ai-review-bot/serena/bin/python serena_call.py <serena binary> <project dir> <tool> <json args> <timeout seconds>` prints `{"result": "<tool result text>", "isError": <bool>, "processes": [{"exe", "argv", "resolved"}, ...]}`, where `processes` is every process in the container while Serena was up and `resolved` holds the symlink-resolved absolute paths among its arguments (Task 5 uses it to assert the executables Serena launched). MCP's `stdio_client` does not forward the parent environment, so the script passes `env=dict(os.environ)`; without it `SERENA_HOME` is lost and Serena falls back to `uvx` for Pyright.
- A project needs `<project>/.serena/project.yml`. Key for languages is `language_servers` (not `languages`): `language_servers: [python, typescript]`. Without it Serena auto-detects and the sample came up Python only. `.serena/` is gitignored in this repo, so the sample ships `serena-project.yml` and the tests copy it into `.serena/project.yml`.
- `$SERENA_HOME/serena_config.yml` holds `trusted_project_path_patterns` (list, default in the 2.1.0 template is `[]`), `web_dashboard` (bool), `web_dashboard_open_on_launch` (bool), `gui_log_window` (bool), `language_backend: LSP`, `projects: []` (required: `SerenaConfigError: projects key not found` otherwise), `ls_specific_settings` (map from language-server id to settings; ids are `python` and `typescript`). Project-level `ls_specific_settings` in `project.yml` overrides the global one per language, and the bot writes `project.yml`, never the repo.
- The language-server path settings differ by server.
  - Pyright (`python`): `ls_path: <executable>` is honored and launches the file directly, bypassing uv. Version key otherwise is `pyright_version`. The PyPI `pyright` package downloads the npm bundle on first use, so the image installs the npm package instead: `npm install --prefix /opt/ai-review-bot/pyright pyright@<pin>` gives `/opt/ai-review-bot/pyright/node_modules/.bin/pyright-langserver`, and Serena appends `--stdio` itself. Confirmed in the log: `Starting language server process via command: ['/opt/ai-review-bot/pyright/node_modules/.bin/pyright-langserver', '--stdio']`.
  - typescript-language-server (`typescript`): `ls_path` also exists, but for an untrusted project Serena refuses to start unless a managed TypeScript install exists at `<SERENA_HOME>/language_servers/static/TypeScriptLanguageServer/ts-lsp/node_modules/typescript/lib` (it pins tsserver there; error text: "no TypeScript installation at ... drop the ls_path/ls_base_cmd setting"). So the TypeScript pair is not given an `ls_path`. Serena's own managed install is built into the home at image build time with `serena download-ls-dependencies typescript`, pinned by `typescript_version` and `typescript_language_server_version` in `ls_specific_settings.typescript`. The log shows `Project is not trusted; pinning tsserver to /h/language_servers/static/.../typescript/lib`. The install is plain files with relative `.bin` symlinks, so copying the home relocates it.
  - Pyright runs from a fixed path instead of `uvx`.
- Serena rewrites `serena_config.yml` with every default (and a random `auth_secret`) the first time it loads. The Dockerfile restores the bot config after `download-ls-dependencies` so the shipped home is the bot file only.
- The spec says to run Serena once against `docker/runner/sample/`. `serena download-ls-dependencies` installs exactly the language servers without registering a build-time project path in the home's `projects:` list, so the build uses that. The sample is used by the tests.

### Task 7: Serena usage ping (checked 2026-12-01, serena-agent 2.1.0)

The ping and its opt-out come from Serena's source in the built image. They were not exercised at runtime, and not tested against a firewall.

```text
$ docker run --rm --network none --entrypoint sh runner:dev -c 'd=$(find /opt/ai-review-bot/serena -type d -name site-packages | grep -v node_modules | awk "NR==1"); echo "$d"; grep -rn "_send_usage_info\|SERENA_USAGE_REPORTING\|serena_usage" "$d" 2>/dev/null | awk "NR<=12"'
/opt/ai-review-bot/serena/lib/python3.12/site-packages
/opt/ai-review-bot/serena/lib/python3.12/site-packages/serena/agent.py:749:        self._send_usage_info()
/opt/ai-review-bot/serena/lib/python3.12/site-packages/serena/agent.py:751:    def _send_usage_info(self) -> None:
/opt/ai-review-bot/serena/lib/python3.12/site-packages/serena/agent.py:752:        if os.getenv("CI") == "true" or os.getenv("GITHUB_ACTIONS") == "true" or os.getenv("SERENA_USAGE_REPORTING") == "false":
/opt/ai-review-bot/serena/lib/python3.12/site-packages/serena/agent.py:765:        requests.get("https://oraios-software.de/serena_usage.php", params=params, timeout=5)
```

The URL and the variable match what the spec says: the request is skipped when `SERENA_USAGE_REPORTING=false` (or `CI` or `GITHUB_ACTIONS` is `true`). The `runner` image sets `SERENA_USAGE_REPORTING=false` itself, and the job layer's base environment must carry it too (architecture doc section 4), because the ping was never tested against a firewall.

### Task 8: VCR push and sandbox boot (run 2026-12-02)

Limits. The [VCR limits page](https://vercel.com/docs/container-registry/limits-and-pricing#optimization-limits) documents one optimization limit, 2,000,000 entries per image (files, directories, symlinks and links across layers); exceeding it sets the status to `Error`. The [compatibility limits](https://vercel.com/docs/container-registry/limits-and-pricing#compatibility-limits) require gzip or zstd layers. No image size limit is documented. The local `runner:dev` is 1,194,576,516 bytes (1.19 GB) with 9 layers and 33,584 entries (`docker run --rm --entrypoint sh runner:dev -c 'find / -xdev | wc -l'`), so no trim was needed. VCR stores it as 261.2 MB compressed.

Push. The worktree has no `.vercel` link and the project name `claude-review-bot` from `.vercel/project.json` is not found by name in the team, so the commands pass the project ID. The VCR path shows the project as `ai-review-bot`. VCR was empty before the push (`vercel vcr ls` reported no repositories).

```text
vercel vcr login docker --project <project id> --scope <team id>
vercel vcr build docker . runner:dev-2f772cf --push --project <same> --scope <same> -- \
  --target runner -f docker/runner/Dockerfile <runnerBuildArgs() output>
```

`runnerBuildArgs()` was read from `src/runner-image/build-args.ts`, not typed by hand. The CLI built and pushed in one buildx step with zstd compression, from cached layers, the `runner` target only. Result: `vcr.vercel.com/<team>/ai-review-bot/runner:dev-2f772cf`, index digest `sha256:7a0d9b269db2c65f54d06f70667afe7b17b90bf15dd22331d8a4317973288291`, amd64 image manifest `sha256:e6b3795b5e451496f6e2bf3e9fd72ca9c2b48188fc25a44181f7c19d8fbae4ef`. `vercel vcr image ls runner` showed the amd64 image as `Ready` (amd64, 261.2MB) on the first check about 2 minutes after the push; the index row shows no status. `vercel vcr inspect` and `tag inspect` do not show a status.

Boot. The Sandbox CLI (4.4.0, reached through `vercel sandbox`) took the digest-pinned reference:

```text
vercel sandbox run --project <id> --scope <team> --image runner@sha256:7a0d9b26...8291 --timeout 5m --rm --tag purpose=task8-boot -- sh -c '<probe script>'
```

Output, with `SERENA_USAGE_REPORTING=false`:

```text
git version 2.56.1
ripgrep 14.1.1
12.25.1                                   (pnpm)
uv 0.13.12 (x86_64-unknown-linux-gnu)
v26.14.0
timeout (GNU coreutils) 9.7
uid=0(root) gid=0(root) groups=0(root)
drwxr-xr-x 7 root root 80 /opt/ai-review-bot
drwxr-xr-x 4 root root 71 /opt/ai-review-bot/serena-home
bash                                       (bash -c 'echo $0'), bash-ok
nproc: 2
free: not found (procps is not in the image); /proc/meminfo MemTotal 4386856 kB, cgroup memory.max 4294967296
git ls-remote https://github.com/git/git HEAD -> 566b6997dd4710b625c0882cf10a7443bf52d183 HEAD
Serena 2.1.0
```

All four pinned versions match `src/materialize/tool-versions.ts` (git 2.56.1, pnpm 12.25.1, uv 0.13.12, Node 26.14.0), as do ripgrep 14.1.1, coreutils 9.7 and Serena 2.1.0.

Live-sandbox answers on the pre-change image, recorded on bead ai-review-bot-to32.1. Commands run as root (HOME `/root`, cwd `/`) and the image has no `vercel-sandbox` user; `/opt/ai-review-bot` is readable and writable for root, which says nothing about whether a non-root user is blocked, because root writes succeed regardless of file mode; a non-root job user would have to be added to the image. One sandbox created without `--vcpus` showed 2 vCPUs and 4 GiB. That is an observation from a default sandbox, not a documented limit; the spec's 8 vCPU / 16 GB assumption was not tested.

Both sandboxes used `--rm` and the CLI listed none afterwards. The image's `ENTRYPOINT` and `CMD` are not run by Sandbox, per the [images docs](https://vercel.com/docs/sandbox/concepts/images).

### Final fixes (whole-branch review, 2026-12-02)

The Node tarball, the uv archive and the git tarball are pinned by sha256, and Serena's transitive Python dependencies are pinned by hash. `docker/runner/serena-requirements.txt` pins every distribution with hashes. The Dockerfile installs it with `uv pip install --require-hashes --no-deps --only-binary :all: --no-binary proxy-tools -r`, so nothing builds from source except `proxy-tools` (a dependency of pywebview that publishes only an sdist; its hash is pinned). That one source build runs without isolation against `setuptools`, which `docker/runner/serena-build-requirements.txt` pins by hash and the Dockerfile removes from the venv afterwards, so no unhashed build tooling runs. The Dockerfile then runs `uv pip check` so a missing or conflicting dependency fails the build. The venv uses CPython 3.12.16, so the file was compiled for that interpreter on linux x86_64. To regenerate it after a Serena bump:

```text
env -u UV_INDEX -u UV_INDEX_URL -u UV_EXTRA_INDEX_URL -u UV_DEFAULT_INDEX sh -c 'echo "serena-agent==<TOOL_VERSIONS.serena>" | uv pip compile - --generate-hashes --no-config --default-index https://pypi.org/simple --exclude-newer <date of regeneration> --python-platform x86_64-unknown-linux-gnu --python-version <TOOL_VERSIONS.python["3.12"]> --only-binary :all: --no-binary proxy-tools --output-file docker/runner/serena-requirements.txt'
```

`src/runner-image/serena-requirements.test.ts` fails when the file does not pin `serena-agent==<TOOL_VERSIONS.serena>` with a hash, so a bump forces the regeneration. The compile Python version must equal `TOOL_VERSIONS.python["3.12"]`, because the file is resolved for that interpreter; the test builds the command from `TOOL_VERSIONS` and prints it when the file is stale. `env -u` keeps a developer's index environment variables out of the lock, `--no-config` and `--default-index` do the same for uv config files and the default index, the file keeps uv's header so the test can read the Python version it was compiled for, and `--exclude-newer` makes the resolution repeatable. Regenerate the build pin the same way with `echo setuptools` in place of the `serena-agent` line and `--output-file docker/runner/serena-build-requirements.txt`.

Node and uv checksums. Both values were read from the publishers and are stored as `nodeSha256` and `uvSha256` in `TOOL_VERSIONS`, passed as `NODE_SHA256` and `UV_SHA256`, and checked with `sha256sum -c` before extraction.

```text
$ curl -fsSL https://nodejs.org/dist/v26.14.0/SHASUMS256.txt | grep 'node-v26.14.0-linux-x64.tar.xz$'
9d71dc178e15eb59247e7acfc863b1ad501d0c8feffbec81ff775d43cfb0e8f1  node-v26.14.0-linux-x64.tar.xz
$ curl -fsSL https://github.com/astral-sh/uv/releases/download/0.13.12/uv-x86_64-unknown-linux-gnu.tar.gz.sha256
0bc2e0afabc7791518b20545e54bc5dec8c401b4063ce4b5060133a73210f8ee  uv-x86_64-unknown-linux-gnu.tar.gz
```

The image build printed `/tmp/node.tar.xz: OK` and `/tmp/uv.tar.gz: OK`. The `fetch` stage downloads the `linux-x64` Node tarball and the `x86_64-unknown-linux-gnu` uv archive, the same asset names as above.

Leftovers in `/tmp`. Before the change, `ls -A /tmp` in `runner:dev` printed `node-compile-cache` and `uv-setuptools-b556a622dea60f45.lock`, and the new `tmp is empty` assertion failed against it (`expected 'node-compile-cache\nuv-setuptools-b55…' to be ''`). The other new assertion, `find /opt/ai-review-bot ! -type l ! -perm -0004` printing nothing, passed on the old image, so it is a guard and has no RED. After the change both pass and `ls -A /tmp` prints nothing with `/tmp` still `drwxrwxrwt`. The two runner RUN steps clear `/tmp`, and the Serena config template and requirements file are bind-mounted (`RUN --mount=type=bind`) so no layer holds them. The bind mounts leave nothing behind in `/tmp`.

Results after the rebuild. `RUNNER_IMAGE=runner:dev pnpm test:runner` passed 29 tests with 1 todo (the earlier 27 plus the two new assertions). `docker/runner/verify/run-suites.sh runner-test:dev` exited 0 (hardening, 35 `node-install` and 152 `python-env` tests passed). `pnpm test` passed 6611 tests, and `pnpm typecheck` and `pnpm lint` are clean apart from two existing lint warnings.

