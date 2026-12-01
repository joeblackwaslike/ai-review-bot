# Tool loop pass gate and Serena survey

Fixed on 2026-11-30, before any live run of the reviewer tool loop. Spec: `docs/superpowers/specs/2026-11-28-reviewer-tools-design.md`.

## Part 1. Serena survey

### Version

`docs/architecture/repo-materialization-caching-and-dependencies.md` (sections 4 and 11) says "Serena (pinned)" and never names a version. This survey ran the newest PyPI release, `serena-agent==2.1.0` (`serena --version` prints `Serena 2.1.0`), through `uvx --from serena-agent==2.1.0 serena`. The image build must write the chosen version into the architecture doc; until it does, 2.1.0 is the surveyed version.

### Languages and language servers

Source: the registered keys in `LanguageServerRegistry` and the module that implements each, from `solidlsp/language_servers/` in 2.1.0. Module names are the evidence for which server each key drives. Only Python and TypeScript were run (see Latency).

| Key | Server module |
|---|---|
| python | pyright_server (Pyright 1.1.403, measured install) |
| python_basedpyright | basedpyright_server |
| python_jedi | jedi_server |
| python_pyrefly | pyrefly_server |
| python_ty | ty_server |
| typescript | typescript_language_server (typescript-language-server 5.1.3 with TypeScript 5.9.3, measured install) |
| typescript_tsgo | tsgo_language_server |
| typescript_vts | vts_language_server |
| deno | deno_language_server |
| vue, svelte, astro, angular | vue_language_server, svelte_language_server, astro_language_server, angular_language_server |
| html, scss, json, yaml, toml, markdown | vscode_html_language_server, some_sass_language_server, json_language_server, yaml_language_server, taplo_server, marksman |
| go | gopls |
| rust | rust_analyzer |
| java | eclipse_jdtls |
| kotlin | kotlin_language_server |
| scala, groovy, clojure | scala_language_server, groovy_language_server, clojure_lsp |
| csharp, csharp_omnisharp, fsharp, vbnet | csharp_language_server, omnisharp, fsharp_language_server, vbnet_language_server |
| cpp, cpp_ccls | clangd_language_server, ccls_language_server |
| ruby, ruby_solargraph | ruby_lsp, solargraph |
| php, php_devsense, php_phpactor, php_phpantom | intelephense, devsense_php_language_server, phpactor, phpantom |
| swift | sourcekit_lsp |
| dart | dart_language_server |
| lua, lua_emmylua, luau | lua_ls, emmylua_ls, luau_lsp |
| bash, powershell | bash_language_server, powershell_language_server |
| elixir, erlang, haskell, ocaml, elm, gleam | elixir_tools, erlang_language_server, haskell_language_server, ocaml_lsp_server, elm_language_server, gleam_language_server |
| terraform, ansible, nix, rego, cue | terraform_ls, ansible_language_server, nixd_ls, regal_server, cue_language_server |
| zig, crystal, haxe, fortran, ada, pascal, perl, r, julia, julia_fatou, matlab, lean4, latex, solidity, wolfram, nextflow, systemverilog, hlsl, msl, qml, gdscript, al, bsl | zls, crystal_language_server, haxe_language_server, fortran_language_server, ada_language_server, pascal_server, perl_language_server, r_language_server, julia_server, fatou_language_server, matlab_language_server, lean4_language_server, texlab_language_server, solidity_language_server, wolfram_language_server, nextflow_language_server, systemverilog_server, hlsl_language_server, msl_language_server, qml_language_server, godot_language_server, al_language_server, bsl_language_server |

Not measured: whether each of the non-Python, non-TypeScript servers installs and starts without its own toolchain (JDK, .NET, Go, and so on). Treat every row except `python` and `typescript` as listed, not verified.

### First-use latency (this machine)

Machine: M1 MacBook Pro, macOS (Darwin 25.5), uv 0.13.7, network available. Command, run from a throwaway Git repo holding one `.py` file (two functions) and one `.ts` file with a `tsconfig.json`: `serena project create --ls <lang> --index`. That starts the language server, requests symbols for the file and exits. The timer includes `uvx` and Serena process start-up, so it overstates the server alone. One sample file means it says nothing about indexing cost on a real repo.

"Cold" means `SERENA_HOME/language_servers` was removed first, so Serena had to reinstall the server. The uv and npm download caches were already warm, so cold here excludes network download time.

| Language server | Cold (s) | Warm, three runs (s) |
|---|---|---|
| Pyright (python) | 1.93 | 1.55, 1.37, 1.69 |
| typescript-language-server (typescript) | 2.96 | 1.57, 1.42, 1.49 |

Not measured: a truly empty-cache first run with network download, and latency on a real-size repo. Both belong in the runner-image work.

### Image size

NOT YET MEASURED. Measure when the runner image (bead t5ef) exists. Reference only: `SERENA_HOME/language_servers` held 25 MB for the TypeScript server and 0 B for Pyright, because Pyright runs through `uvx` and lives in the uv cache, not in the Serena home. The image must include that uv cache entry.

IMAGE_SIZE_MB: TODO(t5ef)

## Part 2. Pass gate

Version 1, as fixed on 2026-11-30. The matching step in "Outcome and denominators" was amended the same day, before any live run; see Amendments at the end.

### Corpus

Every replay fixture in `src/replay/fixtures` whose `*.labels.json` has at least one finding labelled `fixed` or `rejected`. Those labels are the harness's own outcome labels (`Label = "fixed" | "rejected" | "deferred" | "unadjudicated"` in `src/replay/types.ts`). On 2026-11-30 that is 46 of the 61 labelled fixtures, holding 638 fixed and 325 rejected findings in total (all findings, not only cross-file).

Provisional labels count. 55 of the 61 label files have `"provisional": true` and 6 have `false`. Of the 46 corpus fixtures, 40 are provisional and 6 are not. Provisional labels are the only labels the harness has, so they count as outcomes (controller ruling).

Frozen at this gate's commit. The corpus is the 46 fixture ids listed in `docs/replay/tool-loop-gate-corpus.txt` (sorted, one per line, generated by the command in that file's first line). Fixtures added later do not join this gate.

### Pairing

A pairing unit is one fixture id. The anthropic and openai variants of the same PR are separate fixtures with separate labels and the harness treats them as separate runs, so they are separate units (46 units, not one per PR).

The same PRs (same fixtures, same head and base) run twice: once through the diff-only baseline and once through the tool loop, with the same model, prompts apart from the tools, and settings. Both runs are replayed live (`replay --live`). A PR counts only if both runs completed.

### Cross-file findings

A finding is cross-file when its text names a repository file path other than the path it is anchored to, and that path exists in the PR's head tree. The check is a deterministic script over the claim text and the head tree listing, written before the first live run. No model decides it and no one decides it after seeing results.

### Outcome and denominators

Only findings with a recorded outcome count: label `fixed` or `rejected`. `deferred` and `unadjudicated` are excluded from every count and every denominator.

How a live finding gets its label. Fixture labels are keyed to the original run's claim ids (for example `r0:c4370326413:0`). The existing deterministic step is in `runLiveTier` in `src/replay/live.ts`. For each live finding it takes the recorded claims of that round, keeps only claims that sit in a confirmed repeat pair in the fixture's `repeatPairs` (`confirmedClaimIds`), and takes the first one for which `isSameClaim(finding, claim)` from `src/claim-dedupe.ts` is true (same path, anchors within the line window, title token and identifier overlap). The matched claim's label is the finding's label. A finding with no match, or whose match is not `fixed` or `rejected`, is counted as new and unlabeled (`newUnlabeled`) and is excluded from both denominators. No model adjudicates anything. The step is identical for both arms: same function, same fixtures, same labels, same claim lists, no arm-specific input. Nobody adds a tie-break or a second matching pass after seeing results; the first-match order is the existing code's order.

This step can only label findings that restate a recorded claim in a confirmed repeat pair. In the 46 corpus fixtures that is 7 `fixed` and 26 `rejected` claims, out of the 638 and 325 above. The cross-file subset is smaller still. The gate rests on what this step can label and is not widened afterwards.

- `fixed_xf(run)`: cross-file findings labelled `fixed`, summed over the corpus.
- `rejected_xf(run)`: cross-file findings labelled `rejected`, summed over the corpus.
- `rejected_share(run) = rejected_xf / (fixed_xf + rejected_xf)`, over cross-file findings.

### Pass

Both must hold:

1. `fixed_xf(tool loop) > fixed_xf(baseline)`: strictly more cross-file findings fixed in total.
2. `rejected_share(tool loop) <= rejected_share(baseline)`.

If `fixed_xf + rejected_xf` is 0 for either run, the gate fails (no evidence). Anything else fails the gate. The thresholds above do not change after the first live run; a change means a new gate version recorded here with its date and reason.

## Amendments

The text above is gate version 1, fixed on 2026-11-30 before any live run. It is kept as written. Version 2 below replaces version 1 wherever they differ, and the rest of version 1 (corpus, pairing, cross-file definition, outcome set, pass rule, no-evidence rule) stands.

### Gate version 2 (2026-11-30, before any live run)

Reason: version 1 labels a live finding only when it restates a claim that sits in a confirmed repeat pair. In the 46 corpus fixtures that is 7 `fixed` and 26 `rejected` claims out of 638 and 325, so the gate would very likely end with no evidence. No live run has happened yet, so the change cannot have been shaped by results.

Changes:

1. Matching. A live finding is matched against every claim of the fixture (all rounds, `fixture.rounds[*].claims`) that has a label entry, not only claims in a confirmed repeat pair. The match is the same `isSameClaim(finding, claim)` from `src/claim-dedupe.ts`, first match in claim order, and the matched claim's label is the finding's label. Only `fixed` and `rejected` count; a first match labelled `deferred` or `unadjudicated`, or no match, counts as new and unlabeled. Provisional labels still count.
2. Reported counts. Each arm reports its findings, its labeled findings (fixed, rejected) and its new unlabeled findings, overall and for the cross-file subset, so the size of the evidence is visible next to the verdict.
3. Credit once. Each labeled claim is credited at most once per arm. A later finding that restates an already credited claim, in the same round or another round, counts as a repeat match and adds to no outcome. A finding that restates two claims is credited to the first in claim order only.
4. Symbols. Replay uses lexical symbols only (no Serena or language server). A pass is therefore not a result for the production tool set.
5. Arm validity. `--gate` refuses (exit 2) runs that are not complete runs of strategy `a` and `tool-loop` over the same fixtures (see "When `--gate` exits 2" under Running the gate), and prints how many rounds the tool arm lost its tools in (the round signal fired). Only the (fixture, round) pairs both arms completed are scored.
6. Unchanged. The pass rule (strictly more cross-file findings fixed in total, and a rejected share no higher than the baseline's), the zero-evidence fail rule, the 46-fixture frozen corpus and the pairing rules.

Implementation, written before the first live run and independent of any model: `src/replay/tool-loop-gate.ts`. Cross-file means the finding's title or body names a full repository path that exists in the head tree and differs from the finding's anchor path (bare base names do not count). The head tree comes from `git ls-tree -r --name-only <headSha>` in the cached clone of the repository. Paired means a (fixture, round) that both arms completed.

### Running the gate

1. Put the 46 corpus fixtures and their `.labels.json` files in one directory (symlinks in a temp directory work), so `--fixtures` selects exactly the frozen corpus. The corpus file lists labels file names with the `.labels.json` suffix kept; strip it to get the fixture ids.
2. Baseline arm: `bun src/cli.ts replay --live --strategy a --max-cost <usd> --fixtures <dir> --save-run baseline.json`.
3. Tool arm: `bun src/cli.ts replay --live --strategy tool-loop --allow-checkout --max-cost <usd> --fixtures <dir> --save-run tool-loop.json`. `--allow-checkout` is required because this strategy clones the PR repository from GitHub (see the cost estimate for what that costs). It also prints the `agent_run` table. The table sums retries per strategy and shows each tool's call count with its error count in parentheses when it had errors.
4. Verdict: `bun src/cli.ts replay --gate baseline.json,tool-loop.json --fixtures <dir>`. Exit code 0 is a pass, 1 a fail and 2 means the inputs cannot be scored (see below). `--gate` takes only `--fixtures`. Any other flag, including `--seeds`, `--max-cost`, `--allow-checkout`, `--save-run`, `--rounds` and `--experiment`, is rejected with exit 2.

`replay --live` itself still prints counts from the v1 matching (confirmed repeat pairs only) in its per-round lines, while `--gate` uses v2 matching, so the two sets of numbers differ. The gate verdict is the `--gate` output. `tool-loop` runs print the lexical-symbols notice at the start. For every strategy, `replay --live` stops the whole run and exits 1 when the cost cap is reached or a round cannot be priced. It also prints `spent $X of cap $Y` at the end, marked `(estimated)` when the strategy has no actual cost (strategy `a`) or a round was unpriced. If the spend is above the cap, which a round that is already running can cause, it prints `WARNING: spend exceeded the cap` and exits 1.

### Saved runs

`--save-run` writes the file after every fixture and when the run fails or stops, so a finished fixture is never lost. Each saved run carries:

- `complete`: true only when the whole run finished. A cap stop, an unpriced stop, a failed round or a skipped round makes it false. `stopped` says why, and a run still in progress is saved as incomplete with `stopped` set to "in progress".
- `meta`: the strategy, the models the rounds were routed to, and the `--as` reviewer (null when not set). Each round also records its model.
- `checkoutUnavailable`: the fixture ids and round numbers skipped because the repository checkout could not be made.

An incomplete run never replaces a complete file. If the `--save-run` path already holds a complete run, the incomplete result goes to `<file>.partial` and the run prints where. The gate never reads `.partial` files unless you pass one explicitly, and then it refuses it as incomplete. The file is written through a uniquely named temp file with mode 0600. Before the first paid call the run checks that the directory of the `--save-run` path exists and is writable and exits 2 if it is not.

### When `--gate` exits 2

`--gate` prints `gate INVALID: <cause>` and exits 2 when any of these hold:

- A run file is missing, is not valid JSON or has the wrong shape (checked with a schema: `rounds` must be an array and each round needs its fixture id, round number and findings).
- A fixture file, a labels file or the head tree listing cannot be read.
- The runs are not a baseline run of strategy `a` and a `tool-loop` run.
- Either run is incomplete. The message names the reason from `stopped`.
- The arms cover different fixtures, were run with different `--as` reviewers, or used different models in a paired round.
- Fewer than `MIN_PAIRED_ROUNDS` (10, in `src/replay/tool-loop-gate.ts`) rounds are paired.

### A fixture whose checkout is unavailable

A fixture whose head commit cannot be fetched is skipped by the tool arm and reported as `checkout unavailable`. The saved tool arm is then incomplete, and its `stopped` field lists the skipped rounds, so `--gate` exits 2. The baseline arm does not need a checkout and still covers the fixture, so the arms would also be unpaired.

To recover, first retry the tool arm: a failed fetch is sometimes transient. If the same rounds are unavailable again, remove those fixtures (and their `.labels.json` files) from the `--fixtures` directory and re-run both arms over the same smaller set, since `--gate` requires the same fixtures in both arms. The exclusion list is decided only from the checkout availability recorded for each fixture (the fetch of the PR head failing), never from either arm's results, and it is written down before any scoring. The baseline is the cheaper arm to repeat. Dropping fixtures changes the frozen 46-fixture corpus, so record the change here as a new gate version with its date and reason before the re-run.

Nobody runs steps 2 and 3 until the spend in [tool-loop-cost-estimate.md](tool-loop-cost-estimate.md) is approved.
