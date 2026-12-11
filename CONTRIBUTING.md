# Contributing

## Setup

```bash
git clone https://github.com/joeblackwaslike/ai-review-bot.git
cd ai-review-bot
pnpm install
cp .env.example .env   # fill in your values
```

## Local webhook testing

GitHub can't reach localhost directly. Use [smee.io](https://smee.io) to proxy webhooks:

1. Go to [smee.io](https://smee.io) and create a channel
2. Set your GitHub App's Webhook URL to the smee channel URL
3. Run the forwarder:

```bash
bunx smee-client --url https://smee.io/<your-channel> \
  --target http://localhost:3000/api/github/webhook
```

4. In a separate terminal:

```bash
pnpm dev
```

## Code quality

```bash
pnpm typecheck   # must pass
pnpm lint        # must pass (biome)
pnpm test        # must pass (vitest)
```

All three must pass before opening a PR. To auto-fix lint issues: `pnpm lint:fix`.

Use the `pnpm typecheck` and `pnpm build` scripts, not a bare `tsc`: `tsc` runs from the `typescript7` alias because typescript-eslint cannot load TypeScript 7; `pnpm lint:eslint` runs the strict ESLint config on its own while existing violations are being fixed.

## Commit messages

Commits follow [Conventional Commits](https://www.conventionalcommits.org). A `commit-msg` hook runs commitlint and rejects anything else; `pnpm commit` walks you through one.

## Docs

```bash
pnpm docs:dev      # live-reload docs at localhost:5173/ai-review-bot/
pnpm docs:build    # production build
pnpm docs:preview  # preview production build locally
```

The docs site deploys automatically to GitHub Pages on every push to `main` that touches `docs/`.

## Pull request

- Use [conventional commits](https://www.conventionalcommits.org/) for commit messages
- One logical change per PR
- Update `AGENTS.md` (and the `docs/architecture/` file it points to) and `README.md` if you change behavior, add config options, or add/remove agent skills
- If you add a Tier 1 skill, add its file to `TIER1_SKILL_FILES` in `src/skill-names.ts`. If you add a Tier 2 skill, add its file to `TIER2_SKILL_FILES` there and register a detector in `TIER2_DETECTORS` in `src/tier2.ts`. Update the skills table in both docs for either tier
