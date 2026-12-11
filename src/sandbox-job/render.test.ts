import { describe, expect, it } from "vitest";
import { parseReviewMetadata } from "../review.js";
import type { Finding } from "./protocol.js";
import { renderSandboxDecision, type TrustedInputs } from "./render.js";

const trusted: TrustedInputs = {
	commentPrefix: "AI Review",
	reviewCount: 3,
	headSha: "a".repeat(40),
	reviewer: "claude",
	model: "anthropic/m",
	cost: 0.5,
	validLinesByPath: new Map([["src/a.ts", new Set([3, 4])]]),
};

const finding = (over: Partial<Finding> = {}): Finding => ({
	path: "src/a.ts",
	line: 3,
	severity: "P2",
	text: "a problem",
	agent: "code-reviewer",
	...over,
});

describe("renderSandboxDecision", () => {
	it("output is COMMENT regardless of findings", () => {
		const cases: Finding[][] = [
			[],
			[finding()],
			[finding({ severity: "P0" }), finding({ path: null, line: null })],
			Array.from({ length: 30 }, (_, i) =>
				finding({ severity: "P0", line: 3 + (i % 2) }),
			),
		];

		for (const findings of cases) {
			expect(renderSandboxDecision(findings, trusted).event).toBe("COMMENT");
		}
	});

	it("turns anchored findings into RIGHT-side inline comments", () => {
		const decision = renderSandboxDecision([finding()], trusted);

		expect(decision.comments).toEqual([
			{
				path: "src/a.ts",
				line: 3,
				side: "RIGHT",
				body: expect.stringContaining("a problem"),
			},
		]);
		expect(decision.comments[0]?.body).toContain("P2");
	});

	it("moves a finding off the diff into the body instead of anchoring it", () => {
		const decision = renderSandboxDecision(
			[finding({ line: 99, text: "stray" })],
			trusted,
		);

		expect(decision.comments).toEqual([]);
		expect(decision.body).toContain("stray");
	});

	it("lists unanchored findings in the body", () => {
		const decision = renderSandboxDecision(
			[finding({ path: null, line: null, text: "general note" })],
			trusted,
		);

		expect(decision.body).toContain("general note");
		expect(decision.metadata.generalFindings).toBe(1);
	});

	it("renders metadata from trusted inputs only", () => {
		const decision = renderSandboxDecision([], trusted);

		expect(decision.body).toContain(
			`<!-- ai-review:sha=${trusted.headSha} -->`,
		);
		expect(decision.body).toContain("<!-- ai-review:reviewer=claude -->");
		expect(decision.metadata).toMatchObject({
			model: "anthropic/m",
			cost: 0.5,
		});
		expect(decision.validLinesByPath).toBe(trusted.validLinesByPath);
		expect(decision.resolvedFindings).toBeUndefined();
	});

	it("sanitizes the agent name it prints", () => {
		const decision = renderSandboxDecision(
			[
				finding({
					path: null,
					line: null,
					agent: "@octocat ![x](https://e.test/a.png)",
				}),
			],
			trusted,
		);

		expect(decision.body).not.toMatch(/@[A-Za-z]/);
		expect(decision.body).not.toContain("e.test");
	});

	it("keeps the body under GitHub's limit and says how many findings it left out", () => {
		const findings = Array.from({ length: 50 }, (_, i) =>
			finding({ path: null, line: null, text: `${i} ${"x".repeat(2000)}` }),
		);

		const decision = renderSandboxDecision(findings, trusted);

		expect(decision.body.length).toBeLessThanOrEqual(65_536);
		expect(decision.body).toMatch(/\d+ more findings? omitted/);
		expect(decision.body).toContain(
			`<!-- ai-review:sha=${trusted.headSha} -->`,
		);
		expect(decision.body).toContain("ai-review-bot");
	});

	it("keeps multi-line finding text inside its list item", () => {
		const decision = renderSandboxDecision(
			[
				finding({
					path: null,
					line: null,
					text: "one\n\n---\n\n# heading\n```\nopen fence",
				}),
			],
			trusted,
		);

		const lines = decision.body.split("\n");
		expect(lines.filter((l) => l === "---")).toHaveLength(1);
		expect(lines.some((l) => /^#+ heading/.test(l))).toBe(false);
		expect(lines.some((l) => l.startsWith("```"))).toBe(false);
		expect(lines.findIndex((l) => l.includes("ai-review:sha"))).toBeGreaterThan(
			lines.findIndex((l) => l.includes("open fence")),
		);
	});

	it("never says APPROVE or requests changes", () => {
		const decision = renderSandboxDecision([], trusted);

		expect(decision.body).not.toMatch(/APPROVE|REQUEST_CHANGES/);
	});

	it("puts the agent on its own line, never on a closing fence", () => {
		const decision = renderSandboxDecision(
			[
				finding({
					path: null,
					line: null,
					text: "Explanation\n```ts\nconst a = 1;\n```",
				}),
			],
			trusted,
		);

		const lines = decision.body.split("\n");
		expect(lines.some((l) => /^\s*```\S/.test(l) && !l.includes("```ts"))).toBe(
			false,
		);
		expect(lines.filter((l) => l.trim() === "(code-reviewer)")).toHaveLength(1);
	});

	it("caps the whole body, commentPrefix and model included", () => {
		const decision = renderSandboxDecision(
			Array.from({ length: 40 }, (_, i) =>
				finding({ path: null, line: null, text: `${i} ${"x".repeat(1900)}` }),
			),
			{
				...trusted,
				commentPrefix: "P".repeat(70_000),
				model: "m".repeat(70_000),
			},
		);

		expect(decision.body.length).toBeLessThanOrEqual(65_536);
		expect(decision.body).toContain("ai-review:sha=");
	});

	it("renders findings from advisory agents as advisory, with severity capped", () => {
		const decision = renderSandboxDecision(
			[
				finding({ agent: "code-review-and-quality.md", severity: "P0" }),
				finding({
					path: null,
					line: null,
					agent: "architect-review.md",
					severity: "P1",
					text: "design note",
				}),
				finding({ line: 4, text: "defect", severity: "P1" }),
			],
			trusted,
		);

		expect(decision.comments[0]?.body).toContain("advisory");
		expect(decision.comments[0]?.body).toContain("P2");
		expect(decision.comments[0]?.body).not.toContain("P0");
		expect(decision.comments[1]?.body).not.toContain("advisory");
		expect(decision.body).toContain("Advisory only");
		expect(decision.body).toContain("design note");
	});

	it("keeps a balanced fence balanced when the text starts with it", () => {
		const text = "```ts\ncode\n```";
		const decision = renderSandboxDecision(
			[finding({ path: null, line: null, text }), finding({ text })],
			trusted,
		);

		const fencesIn = (value: string) =>
			value.split("\n").filter((l) => /^\s*(?:`{3,}|~{3,})/.test(l));
		expect(fencesIn(decision.body)).toHaveLength(2);
		expect(fencesIn(decision.body)[0]).toMatch(/```ts/);
		expect(fencesIn(decision.comments[0]?.body ?? "")).toHaveLength(2);
		expect(decision.comments[0]?.body.split("\n")[0]).toMatch(/P2/);
		expect(decision.comments[0]?.body.split("\n")[0]).not.toContain("```");
	});

	it("carries every field the same-head detection reads", () => {
		const decision = renderSandboxDecision(
			[finding({ severity: "P0" }), finding({ path: null, line: null })],
			trusted,
		);

		expect(parseReviewMetadata(decision.body)).toEqual({
			sha: trusted.headSha,
			review: 3,
			readiness: 1,
			provider: "anthropic",
			reviewer: "claude",
			model: "anthropic/m",
			findings: 1,
			cost: 0.5,
		});
	});

	it("marks cost unavailable and still parses", () => {
		const decision = renderSandboxDecision([], { ...trusted, cost: undefined });

		expect(parseReviewMetadata(decision.body)).toMatchObject({
			cost: undefined,
			readiness: 3,
		});
	});

	it("renders the disclosure notices under the summary, and none when empty", () => {
		const withNotices = renderSandboxDecision([], {
			...trusted,
			notices: [
				"Repository setting review.ignorePaths excluded 2 files from this review.",
				"1 review.ignorePaths glob was too complex and ignored.",
				"Repository rules: REVIEW.md could not be read.",
			],
		});
		expect(withNotices.body).toContain(
			"Repository setting review.ignorePaths excluded 2 files from this review.",
		);
		expect(withNotices.body).toContain(
			"1 review.ignorePaths glob was too complex and ignored.",
		);
		expect(withNotices.body).toContain(
			"Repository rules: REVIEW.md could not be read.",
		);
		const plain = renderSandboxDecision([], trusted).body;
		expect(plain).not.toContain("review.ignorePaths");
		expect(plain).not.toContain("Repository rules");
	});
});
