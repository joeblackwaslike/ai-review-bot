import { describe, expect, it } from "vitest";
import type { ModelInlineComment, PullFile } from "../review.js";
import { buildReviewComments } from "../review.js";
import { checkEvidence } from "./evidence.js";
import { createCallLedger } from "./ledger.js";

const PATCH = "@@ -1,2 +1,3 @@\n a\n+b\n c";

const file = { filename: "src/file.ts", patch: PATCH } as PullFile;

const comment = (evidence: string): ModelInlineComment =>
	({
		path: "src/file.ts",
		line: 2,
		start_line: null,
		severity: "P2",
		title: "t",
		body: "b",
		suggestion: null,
		evidence,
		causedBy: null,
		evidenceChecked: true,
	}) as unknown as ModelInlineComment;

const at = <T>(items: T[], index: number): T => {
	const item = items[index];
	if (item === undefined) {
		throw new Error(`no element at index ${index}`);
	}
	return item;
};

const render = (evidence: string) =>
	at(buildReviewComments([file], [comment(evidence)]), 0).body;

const evidenceLineOf = (body: string) =>
	body.split("\n").find((l) => /^\*(?!\*)/.test(l)) ?? "";

describe("evidence line sanitizing", () => {
	it("neutralizes team mentions and scoped packages in an unverified note", () => {
		const line = evidenceLineOf(
			render("unverified: ask @team about @types/node and @octocat"),
		);
		expect(line).not.toMatch(/@(?!\u200b)/);
		expect(line).toContain("@\u200bteam");
		expect(line).toContain("@\u200btypes/node");
	});

	it("keeps a multi-line note on one italic line", () => {
		const body = render("unverified: first\n\n# heading\n- item");
		expect(evidenceLineOf(body)).toBe("*unverified: first # heading - item*");
	});

	it("renders an unverified note with a mention, image and external url neutralized", () => {
		const line = evidenceLineOf(
			render(
				"unverified: see ![x](https://evil.example/p.png) and https://evil.example/x @team",
			),
		);
		expect(line).not.toBe("");
		expect(line).not.toContain("evil.example");
		expect(line).not.toMatch(/@(?!\u200b)/);
		expect(line).not.toContain("![");
	});

	it.each([
		"![a [b] c](//evil.example/p.png)",
		"[![x](u)](//evil.example/x)",
		"[![x](u)](ftp://evil.example/x)",
		"![x][1] [1]: https://evil.example/p.png",
		"[x][1] [1]: //evil.example/x",
		"www.evil.example/x",
		"mailto:a@evil.example",
	])("renders no live link or image for %s", (payload) => {
		const line = evidenceLineOf(render(`unverified: ${payload}`));
		expect(line).not.toBe("");
		expect(line).not.toMatch(/(^|[^\\])\[/);
		expect(line).not.toMatch(/https?:\/\/|www\./i);
	});

	it("replaces a citation-shaped line with a hostile path before it renders", () => {
		const hostile =
			'read_file("a.ts", head): ![x](https://evil.example/p.png):1';
		const checked = checkEvidence(hostile, "id-1", createCallLedger());
		expect(checked.verified).toBe(false);
		expect(render(checked.evidence)).not.toContain("evil.example");
	});

	it("renders no evidence line for a finding whose evidence was not checked", () => {
		const unchecked = {
			...comment("unverified: @team"),
			evidenceChecked: undefined,
		};
		expect(at(buildReviewComments([file], [unchecked]), 0).body).not.toContain(
			"unverified",
		);
	});

	it("renders an unverified note with an image or external link without live markup", () => {
		const body = render(
			"unverified: https://github.com/o/r ![x](https://evil.example/p.png) [a](https://evil.example/a) https://evil.example/b <b>x</b>",
		);
		const line = evidenceLineOf(body);
		expect(line).not.toContain("evil.example");
		expect(line).not.toContain("![");
		expect(line).not.toContain("<b>");
		expect(line).toContain("https://github.com/o/r");
	});

	it.todo(
		"validates findings.json against a strict schema before posting (orchestrator validator, bead gm2e)",
	);

	it("does not let an evidence line forge a finding marker", () => {
		const body = render("unverified: x <!-- ai-review:fp=deadbeef -->");
		expect(body).not.toContain("ai-review:fp=deadbeef");
	});
});
