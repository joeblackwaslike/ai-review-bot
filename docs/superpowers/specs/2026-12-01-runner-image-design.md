# Runner image and bring-up verification

Status: implemented; see the plan's Findings for what the build resolved.

Bead: ai-review-bot-t5ef. Parent epic: ai-review-bot-to32. Source spec: `docs/architecture/repo-materialization-caching-and-dependencies.md` section 4 and every item marked Verify.

## Intent

The job layer (git cache, worktrees, ripgrep, uv and pnpm installs) is merged and runs on a developer machine. Nothing in the repo launches Serena yet; that arrives with t0c.24. It has never run in the environment production uses. This bead builds the one Linux image that environment boots from, and proves the pieces work inside it with no network. q8gu (orchestration), gm2e (network policy) and t0c.24 (Serena on Vercel) all build on it, so none of them can start before it exists.

## Goals

- One image, `runner`, built `linux/amd64` from `joeblackwaslike/debian:trixie`. Every tool is pinned to an exact version. The npm installs (pnpm, Pyright and the TypeScript pair) are pinned by version only, with no integrity hash.
- Contents: git 2.49 or newer, ripgrep, uv, pnpm 12.25.1, Node LTS, GNU `timeout`, CPython versions under `/opt/ai-review-bot/python`, Serena at a pinned version, and a pre-built Serena home at `/opt/ai-review-bot/serena-home` holding the TypeScript language-server pair Serena would otherwise install on first use. Pyright is installed with npm at `/opt/ai-review-bot/pyright`, outside the home.
- CI builds the image and, inside the `test` image with `--network none`, runs the pnpm hardening suite and the `node-install` and `python-env` tests. The Serena checks run from the host against the `runner` image, on a small Python plus TypeScript sample project.
- Each Verify item in the source spec ends up answered in that doc or recorded in a bead.
- The same image is pushed once to Vercel Container Registry and a real sandbox boots from it.

## Non-goals

- Orchestration, slots, retries and cancellation (q8gu).
- Firewall policy, credential injection and the install-phase egress allowlist (gm2e).
- Seeding a per-worktree Serena home. That belongs to the job layer and t0c.24 (spec section 11), not to the image.
- A local-development image. The source spec keeps Nix and Homebrew for local runs.
- Pushing to Vercel Container Registry from CI.

## Anti-goals

- Anything fetched from the network after the image is built. A tool that needs a runtime download means the image is wrong.
- Weakening a pnpm flag to make a test pass. The spec's fallback is the newest pnpm 11.x, never a weaker argv.
- An image that boots in Docker but that Vercel Container Registry cannot prepare as `linux/amd64`.

## Constraints

- Vercel runs no `ENTRYPOINT` or `CMD` from a custom image. Every process starts through `runCommand`, and commands start in the Dockerfile's `WORKDIR` or `/`.
- The image needs `/bin/bash`. Checked on the base: `/bin/bash` resolves (`/bin` links to `/usr/bin`), the image runs as root, and has no `sudo` or `curl`.
- Debian trixie ships git 2.47.3, below the 2.49 floor. git has to come from somewhere else.
- VCR marks an image `Error` when it exceeds its optimization limits, and the image then can't be used in Sandbox. The limits are not in the docs page checked so far. The bead looks them up, records the built image's size, and trims (fewer CPython versions, no build caches, no docs or test data from installed tools) if it is near them.
- Versions live in `src/materialize/tool-versions.ts` today (pnpm only). The Dockerfile must read from that file, not repeat the numbers.

## Approaches considered

1. Multi-stage Dockerfile on the Debian base (chosen). A builder stage compiles git from a pinned, checksummed source tarball. The final stage installs ripgrep and coreutils from apt, and uv, pnpm, Node and Serena from pinned upstream releases. It matches how Vercel documents custom images and uses the base the owner chose.
2. Nix-built image. Same pins, reproducible by construction, and matches the local setup the spec describes. Rejected: it adds a toolchain this repo doesn't use and a second way to build the image, and the checksum pins already give the same reproducibility.
3. Extend `vercel/sandbox/ubuntu`. What the source spec assumed. Rejected: the owner chose the Debian base, and the docs don't require the Vercel one.

## Design

- Location. `docker/runner/Dockerfile` plus `docker/runner/build.ts`, a script that reads `TOOL_VERSIONS` and passes each value as a `--build-arg`. `TOOL_VERSIONS` grows to cover git, uv, Node, Serena and the language servers, so one file is the source of truth.
- Base pin. `joeblackwaslike/debian:trixie` is a mutable tag, so `TOOL_VERSIONS` records its digest and the Dockerfile uses `FROM joeblackwaslike/debian@sha256:<digest>`. Bumping it is a deliberate commit. apt reads from a dated snapshot.debian.org snapshot whose date is also in `TOOL_VERSIONS`, and ripgrep and coreutils are installed at exact versions, so a later rebuild resolves the same packages.
- git. Trixie ships 2.47.3 and `trixie-backports` has no git package, so build from the upstream tarball with a pinned sha256, in a builder stage, and copy only the install tree into the final image.
- Python. uv installs the CPython versions into `/opt/ai-review-bot/python` at build time. The set is 3.11, 3.12 and 3.13 (decided during design; widen when a target repo needs another), each pinned to an exact patch release in `TOOL_VERSIONS`. `UV_PYTHON_DOWNLOADS=never` is part of the runtime base environment, so a missing version fails fast.
- Serena home. At build time, run `serena download-ls-dependencies typescript` with `SERENA_HOME=/opt/ai-review-bot/serena-home`, language-server versions pinned in `ls_specific_settings`. That command installs the language servers without registering a project path in the home, which running Serena against `docker/runner/sample/` would. The sample is used by the verify tests. The bot-owned `serena_config.yml` from spec section 11 is written into that home.
- Permissions. Everything under `/opt/ai-review-bot` is root-owned and world-readable, not world-writable. The image creates a `vercel-sandbox` user (uid 1000, home `/home/vercel-sandbox`) and sets it as the default `USER`, so the permissions give that user read access and, without capabilities, no write access. A live Vercel Sandbox runs commands as the image's `USER` and gives it every capability, so the permissions protect `/opt` only for a process started through `/usr/local/bin/capdrop`, which drops them (ai-review-bot-to32.3). In that test writes succeeded under `/opt/ai-review-bot`, `/usr/local/bin` and `/etc`, and a process that dropped the bounding set, cleared the capability sets and set no-new-privs before exec was denied on all three. The architecture doc has the details.
- Base environment. The image does not set `ENV` for the spec's base environment. The job layer passes it explicitly to every command, as the spec requires.
- Test stage. The Dockerfile has a `test` target built `FROM runner`. It adds this repo's source and dependencies, installed at build time while the network is on. The `runner` target is what goes to VCR and never contains the repo or vitest. `PNPM_BIN` points at the pnpm baked into `runner`, so the suites exercise the image's pnpm, Node and git. The target also runs as the `vercel-sandbox` user inherited from `runner`, and adds `ENV pnpm_config_pm_on_fail=ignore`, curl, a hostile-fixture lockfile seed and a local node-mirror seed (both downloaded at build time), and `HOSTILE_FIXTURE_DIR` pointing at them.
- CI. A new `runner-image` job, path-filtered by the same git diff step as the pnpm-hardening job (see `.github/workflows/ci.yml`). It builds both targets with `docker buildx build --platform linux/amd64 --load`, then runs the host-driven verify tests against the `runner` image (`pnpm test:runner`, including the Serena checks below) and three suites in the `test` image with `--network none`: the hardening suite, the `node-install` tests and the `python-env` tests (which include uv workspaces). It does not push.
- Serena checks. A script under `docker/runner/verify/` starts the pinned Serena directly through its own command line (the exact command is checked against the pinned version), because the repo has no Serena launcher yet. It points Serena at `docker/runner/sample/`, with a copy of the Serena home at a different path than where it was built. The original home is hidden during the check, and the check asserts the paths of the executables Serena launches as well as the symbol results, so a copy that still points back at the original fails. Pass means a symbol lookup in both the Python and TypeScript files returns the expected symbol with no network. A second hostile fixture carries a `tsconfig` language-service plugin, a `[tool.pyright]` table with `venvPath` and `pythonPath`, and a `.gitignore` that hides a tracked file. Each of the four trust checks is asserted from the language server's logs or process arguments, with a control that fails when the protection is removed. If a check cannot be observed from outside the server, it is recorded as unverified in a bead and not reported as passing.
- Serena install layout. Serena runs from its own uv environment under `/opt/ai-review-bot/serena`. Pyright is installed from npm at a fixed path under `/opt/ai-review-bot/pyright` and Serena reaches it through `ls_path` in `ls_specific_settings`. TypeScript and typescript-language-server are installed into the Serena home by `serena download-ls-dependencies typescript`, because Serena requires its own managed install for untrusted projects, and are pinned through `ls_specific_settings` (key names checked against the pinned version). A warmed uv or npm cache is not enough, because the job environment sets `UV_CACHE_DIR` to a per-root directory (`src/materialize/env.ts`), and Serena's `uvx` launch would miss a cache baked elsewhere. The Serena checks therefore run with the job layer's real environment and an empty cache directory, so any runtime download fails the check. If the copied-home check fails, the home gets a relocation step and the source spec's seed-by-copy design (section 11) is amended.
- git version pin. `TOOL_VERSIONS.git` holds the version and the tarball sha256, both required. `build.ts` passes both.
- Registry. ai-listings pushes its image to GHCR, but Vercel Sandbox pulls custom images only from Vercel Container Registry, so VCR is the one registry here. A GHCR copy would add a second place to keep in sync for no use.
- Vercel push and boot. A manual step, run once at the end of the bead: `vercel vcr build docker . runner:<tag> --push`, wait for VCR to report Ready, then boot a sandbox from it with the Vercel CLI and run `git --version`, `rg --version`, `pnpm --version` and `uv --version`. The CLI subcommands for this get checked against the installed CLI before use. If the CLI has no way to boot a sandbox from the image, a throwaway script calls `Sandbox.create({ image })` from the Sandbox SDK, run outside the repo's dependencies. The bead does not close on Ready alone, because Ready shows the image was prepared and says nothing about whether its tools run. The boot targets the pushed image's digest.

## Verify items

Answered locally, in the image, by the CI job:

- pnpm hardening flags on 12.25.1 (done in #167, re-run in the image).
- `--ignore-pnpmfile` and pnpmfiles that arrive through `configDependencies`. The hostile fixture gets a `configDependencies` vector with a control if it doesn't have one.
- `uv sync` on a uv workspace with sparse checkout, through the existing `python-env` tests.
- Serena key names against the pinned version's templates.
- The four Serena trust checks in spec section 11 (tsserver from Serena's own install, no workspace plugins, Automatic Type Acquisition off, Pyright on the bot's interpreter).

Answered only by a live sandbox, recorded as one follow-up bead (child of the epic) that lists each question, the test to run, and the bead it blocks:

- TLS behind header injection, one request per client (git, uv, the Python model SDK, pnpm). Blocks gm2e.
- Sandbox vCPU and memory limits. Blocks q8gu admission sizing.
- The 24-hour session cap. Blocks q8gu rotation.
- Whether the Python Workflow SDK covers sleep, cancellation and compensation steps. Blocks q8gu.
- Exact firewall policy syntax for method matching and `Host` pinning. Blocks gm2e.
- Which user commands run as in a custom image. Answered on a live sandbox: the image's `USER` (see Permissions).

## Acceptance

- `docker/runner/build.ts` builds the image on a clean machine from the pins in `tool-versions.ts`.
- The CI `runner-image` job is green: hardening suite, `node-install` tests, `python-env` tests and the Serena checks pass with `--network none`.
- Every local Verify item above has an answer in the source spec or a bead.
- The image is in VCR with status Ready, and a sandbox booted from it prints the four tool versions.
- The sandbox-only Verify items are in one bead.

## Left to the builder

- Exact Node LTS, Serena, uv and language-server versions, chosen at build time and written to `tool-versions.ts`.
- How the build script caches layers in CI.
- The contents of the sample Python and TypeScript project, as long as it exercises both language servers.

## Decisions made

- Base is the Debian image the owner chose; the source spec's Ubuntu line gets updated to match.
- CPython 3.11, 3.12 and 3.13.
- CI builds and tests but does not push; the VCR push is manual, once.
- Sandbox-only Verify items become one bead instead of a blocker for this one.
- Repo tests run in a separate `test` stage, so the image that ships holds no repo code.
- The Serena checks use a hostile fixture with controls, the same pattern as the pnpm hardening test.
- A real boot from the pushed image is required to close the bead. If the Vercel CLI can't do it, a throwaway SDK script does.
- Debian packages come from a dated snapshot.debian.org snapshot, and CPython is pinned to exact patch releases, so rebuilding later gives the same tools, apart from one gap. The npm installs (pnpm, Pyright, typescript and typescript-language-server) trust the registry by version, with no lockfile or integrity hash; ai-review-bot-s854 tracks closing that.
