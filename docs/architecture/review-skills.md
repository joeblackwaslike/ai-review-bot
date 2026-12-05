# Review skills

Each skill file is loaded by `buildAgentSystemPrompt(skillPath, ...)` in `src/prompt.ts`. YAML frontmatter is stripped at load time.

**Tier 1** (always run on every PR):

| Skill file | Framework | Focus |
| --- | --- | --- |
| `skills/code-reviewer.md` | `pr-review-toolkit:code-reviewer` | Bug detection, project compliance, ≥80% confidence threshold |
| `skills/silent-failure-hunter.md` | `pr-review-toolkit:silent-failure-hunter` | Swallowed exceptions, empty catch blocks, silent fallbacks |
| `skills/pr-test-analyzer.md` | `pr-review-toolkit:pr-test-analyzer` | Test coverage gaps, criticality scoring 1–10 |
| `skills/security-sast.md` | `security-scanning:security-sast` | Injection, path traversal, XSS, hardcoded secrets |
| `skills/code-review-and-quality.md` | `addyosmani:code-review-and-quality` | 5-axis checklist: correctness, readability, architecture, security, performance |

**Tier 2** (conditionally activated by `detectTier2Skills()` in `src/tier2.ts`):

| Skill file | Trigger |
| --- | --- |
| `skills/type-design-analyzer.md` | PR changes typed files (`.ts`/`.tsx`/`.py`) with type definitions |
| `skills/comment-analyzer.md` | PR changes doc files or adds ≥5 comment lines |
| `skills/security-auditor.md` | PR touches security-sensitive paths or keywords |
| `skills/architect-review.md` | PR modifies architectural boundaries, or ≥300 lines across ≥10 files |

`skills/code-review-excellence/SKILL.md` is not used at runtime — it was the source document for the review mindset philosophy embedded in the skill files above.
