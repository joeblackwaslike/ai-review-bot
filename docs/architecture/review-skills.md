# Review skills

Each skill file is loaded by `buildAgentSystemPrompt(skillPath, ...)` in `src/prompt.ts`. YAML frontmatter is stripped at load time.

**Tier 1** (run on every PR unless disabled by configuration):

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
| `skills/type-design-analyzer.md` | PR changes typed files (`.ts`/`.tsx`/`.py`/`.pyi`) with type definitions |
| `skills/comment-analyzer.md` | PR changes doc files, adds ≥5 comment lines, or has inline documentation changes in a diff under 200 lines |
| `skills/security-auditor.md` | PR touches security-sensitive paths, the title or body mentions at least 2 security keywords, or the patch contains crypto, token or secrets code |
| `skills/architect-review.md` | PR has an `architecture` or `breaking-change` label, changes at least 3 architectural boundary files, or has ≥300 lines across ≥10 files |

`skills/code-review-excellence/SKILL.md` is not used at runtime — it was the source document for the review mindset philosophy embedded in the skill files above.
