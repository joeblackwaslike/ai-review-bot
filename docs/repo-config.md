# Per-repo override file

A repository can narrow how it is reviewed by committing `.ai-review.yaml` at the repo root. The file can only make the review stricter or quieter. The deployment config, env and Edge Config set the ceiling, and the file cannot raise it.

## Where it is read from

The bot reads the file from the repo's default branch, never from the PR head. A PR author cannot change how their own PR is reviewed. A change to the file takes effect once it merges, and the bot caches the result for up to 10 minutes per default-branch commit.

The file must be a regular file of 20 KB or less, valid UTF-8 and valid YAML. The old `.github/ai-review.yml` path is no longer read.

## What a repo can set

| Key | Effect |
| --- | --- |
| `reviewers.<id>.enabled: false` | Turn one reviewer off in this repo. `enabled: true` is accepted and does nothing. |
| `reviewers.<id>.runOn` | Run that reviewer only on these tiers. |
| `reviewers.<id>.skills.<name>.enabled: false` | Turn one skill off for that reviewer. |
| `routing.sensitivePathPatterns` | Extra path fragments that count as sensitive when the PR is classified. A path matches if it contains the fragment, ignoring case. Up to 50 fragments, each 3 to 100 characters. |
| `review.minSeverity` | Drop findings below `P2` or `P1`. `P3` is the default. P0 and P1 are never dropped by the floor. |
| `review.ignorePaths` | Globs for files to leave out of the review. Up to 50 globs, each 3 to 100 characters, in the syntax of the reviewer file tools: a glob without `/` matches the file name at any depth, otherwise it is anchored at the repo root, and `**`, `*`, `?`, `[a-z]` and `{a,b}` work. Matching files are not shown to the reviewer and findings on them are discarded. The review body carries one line with the count, for example `Repository setting review.ignorePaths excluded 2 files from this review.` Only files and inline comments are filtered; general findings carry no path and are not. A glob ending in `/` covers the whole directory (`docs/` is `docs/**`). A glob containing `/` is anchored at the repo root, so `vendor/` does not match `a/vendor/x`; use `**/vendor/` for that. Brace expansion is capped at 1024 alternatives across the whole list; a glob past that matches nothing, and the review body says how many were dropped, for example `2 review.ignorePaths globs were too complex and ignored.` A prior open finding on a file that `ignorePaths` now covers is retired like a finding on a file removed from the PR; a finding on a file still in the review is kept. When every changed file matches, the review is skipped silently: no comment or check run is posted, and the count is only logged. |
| `review.customPrompt` | Review instructions (1 to 2000 characters, not blank). They replace the deployment's custom prompt in this repo; they do not append to it. |
| `review.command` | The slash command that starts a review in this repo. It is one word: `/` followed by 3 to 49 letters, digits, `-` or `_`, starting with a letter or digit. Spaces, backticks, `@`, `<` and other punctuation are rejected. In a comment it matches only as the whole first word, so `/lgtm` does not match `/lgtmx`. |

## Review rules in `REVIEW.md`

Prose rules live in `REVIEW.md` files, not in the YAML. They tell the reviewers what to check, what to skip and how to rate findings. They cannot approve the PR, skip the review, change the review event or allow tools; the review event stays derived from the findings. Rules can lower what is reported ("do not flag style"), and a review with fewer reported findings can end in an approval, but no rule names the verdict.

- A `REVIEW.md` at the repo root applies to the whole repo. It is read from the default branch, never from the PR head, and cached with the same 10 minute rule as the YAML file.
- A `REVIEW.md` in a subdirectory adds rules for changed files under that directory. The bot looks at every ancestor directory of the PR's changed files, and injects the files it finds with the deepest directory last.
- Directories with a path segment in the skip list are not looked up: `test`, `tests`, `__tests__`, `testdata`, `fixtures`, `__fixtures__`, `golden`, `corpus`, `snapshots`, `__snapshots__`, `example`, `examples`, `sample`, `samples`, `demo`, `demos`, `generated`, `vendor`, `third_party`, `third-party`, `thirdparty`, `node_modules`, `bower_components`, `external`, `extern`, `deps`, `godeps`, `pods`, `carthage`, `site-packages`, `contrib`. The list comes from [Anthropic's Code Review customization page](https://code.claude.com/docs/en/code-review-customize), compared against it on 2026-12-10, and segments are compared case-insensitively.
- At most 20 directories are looked up per PR, the ones with the most changed files (ties by path), so a PR that touches many directories can crowd others out; the review body says how many were not looked up. Notes about unreadable or oversize subdirectory files give counts, never directory names. Directory paths longer than 200 characters and paths with control characters are not looked up.
- Caps: 20,000 bytes for the root file, 8,000 for each subdirectory file and 32,000 bytes injected in total. A file over its cap is skipped and the review body says so; the total cap cuts the text and says so.
- All `REVIEW.md` reads share one 5 second deadline. Files that finished are used; the review body says how many were not read. A missing file is normal and adds no note.
- When the bot cannot list the PR's changed files, it reads only the root file.

## What a repo cannot do

- Enable a reviewer or skill that the deployment disabled. Only `enabled: false` has an effect; `enabled: true` is accepted and ignored.
- Add a model, change a model's tier or effort, or change a GitHub App.
- Exceed the deployment's budgets.
- Lower anything: `minSeverity` cannot go below the deployment value, and `runOn` cannot add a tier the deployment excludes.

## Cost and coverage effects

- Sensitive path fragments change which model tier reviews the PR. They do not change which tier decides whether a reviewer runs: both the deployment `runOn` and the repo `runOn` are checked against the tier the deployment routing alone gives. A repo can still route its own PRs to a costlier model tier by adding fragments, which raises its own review cost.
- Disabling a skill, or a severity floor above P3, reduces what a clean review proves. Whenever either is in effect, the review body carries one fixed line, for example `Repository override active: skills security-sast disabled; findings below P2 are hidden.` The floor can come from the deployment or the repo file. The line is the disclosure; it does not change the verdict, so a clean round still approves.
- A repo that disables all five Tier 1 skills runs only the Tier 2 skills a PR activates. When none activates, the bot posts nothing for that PR. A repo that disables all nine skills turns the reviewer off for that repo.

## How layers combine

- A reviewer or skill runs only if every layer leaves it enabled: deployment YAML, env, Edge Config and the repo file (logical AND). A repo disable cannot be undone by an env `enabled=true`.
- `runOn` is the intersection of the layers.
- For `review.customPrompt` and `review.command`, env beats the repo file and the repo file beats YAML.
- If the deployment sets one of these through an environment variable, including the deprecated `REVIEW_COMMAND` and `CUSTOM_REVIEW_PROMPT` aliases, the repo value is ignored and the review body carries one line saying so, for example `Repository setting review.command ignored: the deployment environment sets it.`
- A repo `review.command` replaces the deployment command in that repo. The deployment command does not start a review there.

## An invalid file

An invalid file is ignored as a whole. The review still posts, and its body carries a one-line note that names the problem, for example `.ai-review.yaml is invalid at review/minSeverity (invalid_value)`. The note names the field and the error code, never the value. A missing file is not an error and adds no note.

## Unknown keys

Operator-only keys (such as `review.disabledSkills`) are accepted silently in the repo file and have no effect there. This project's own operator config uses the same filename, so the per-repo reader does not reject keys it does not know. It applies the keys it understands and ignores the rest. A key is reported, in one note naming up to 5 dotted paths (`.ai-review.yaml has keys no schema defines: review.minSeverty`), only when neither the per-repo schema nor the operator schema defines it at that path. A typo is reported. An operator key such as `review.disabledSkills` is ignored without a note. A known key with a bad value still invalidates the whole file.

## Example

```yaml
# .ai-review.yaml
version: 1

reviewers:
  codex:
    runOn: [complex]
  claude:
    skills:
      comment-analyzer:
        enabled: false

routing:
  sensitivePathPatterns:
    - billing/
    - .sql

review:
  minSeverity: P2
  ignorePaths:
    - "**/*.snap"
    - docs/api/**
  customPrompt: |
    This repo targets Node 22 only. Do not suggest compatibility shims for older runtimes.
  command: /review-this
```
