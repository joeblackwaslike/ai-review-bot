# spinup-ts strict layer

## Intent
Bring ai-review-bot to the spinup-ts lint and type standard, as if the repo had been scaffolded from it. The repo already had pnpm, Bun, Biome, Husky, CI and an image-based devcontainer. It lacked ESLint strict, the stricter tsconfig flags, commitlint and lint-staged.

## Goals
- ESLint strict flat config matching the spinup-ts template, enforced with `--max-warnings=0` in CI and pre-push.
- tsconfig flags `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`, `noImplicitOverride`, `verbatimModuleSyntax`.
- commitlint (conventional commits), commitizen, lint-staged, `.editorconfig`.
- All existing violations fixed, with no rule disabled and no suppressions baseline.

## Non-goals
- Moving docs from VitePress to Docusaurus, rewriting the README, or touching the devcontainer.
- Linting `dashboard/` (own workspace) in this effort.

## Approaches
1. Ratchet with an ESLint suppressions baseline: lint stays green, old code is grandfathered.
2. Fix every violation now.
3. Warn only.

Joe chose 2.

## Decisions and calls made along the way
- ESLint 9 with typescript-eslint on `typescript@5.9`. typescript-eslint cannot load TypeScript 7, so `tsc` runs from the `typescript7` alias, the same pairing spinup-ts uses. `eslint-plugin-sonarjs` is pinned to TS 5.9.3 through a scoped pnpm override because it declares `typescript >=5` and pnpm resolved it to 7.
- Plugin versions follow spinup-ts (unicorn 56, sonarjs 3, import-x 4, no-secrets 1) because unicorn 80 and sonarjs 4 fail to load under ESLint 9.
- `eslint-import-resolver-typescript` resolves NodeNext `.js` specifiers to `.ts` files. Without it, 806 imports were reported as unresolved.
- Test files (`*.test.ts`) are outside typed ESLint, as in the template. Biome still lints and formats them. They held 12,543 of the 18,031 first-run violations.
- `import-x/no-relative-parent-imports` is off. The repo uses `../` imports under NodeNext with no bundler (437 hits), and path aliases would break `tsc` output at runtime. This is the one template rule not carried over.
- ESLint parses scripts, config files and `docker/runner` through `tsconfig.eslint.json`, which extends `tsconfig.json`. `tsc` itself still uses `tsconfig.json`. Fixture and sample directories are ignored.
- `typescript` (5.9, used by the editor and ESLint) and `typescript7` (used by `tsc`) both ship a `tsc` bin; always use the `pnpm typecheck` and `pnpm build` scripts, not a bare `tsc`.
- Biome keeps this repo's settings (tabs, 2.4 schema); `.editorconfig` uses tabs to match.
- lint-staged runs Biome only until the code is clean. The ESLint step joins it, and the CI and pre-push gate flips, in the final PR.

## Measurement (production code, after the resolver and test scoping)
4,714 violations: 3,922 errors, 792 warnings, 1,732 auto-fixable, no fatal parse errors. Largest: magic numbers, abbreviations, explicit return types, cognitive complexity, unnecessary conditions and assertions.

## Rollout
Stacked PRs: tooling, tsconfig flags and type fixes, ESLint fixes by rule group, then the CI and hook gate flip.
