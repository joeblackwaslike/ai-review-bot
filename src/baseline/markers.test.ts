import { describe, expect, it } from "vitest";
import { parseReviewMarkers } from "./markers.js";

describe("parseReviewMarkers", () => {
	it("reads cost, agent count and summed tokens from a review body", () => {
		const body = [
			"## Review",
			"<!-- ai-review:cost=0.638744 -->",
			'<!-- ai-review:agents={"r":[{"skill":"a.md","inputTokens":100,"outputTokens":5},{"skill":"b.md","inputTokens":200},{"skill":"c.md"}],"p":[]} -->',
		].join("\n");
		expect(parseReviewMarkers(body)).toEqual({
			cost: 0.638744,
			agents: 3,
			tokens: 305,
		});
	});

	it("skips missing and malformed markers without throwing", () => {
		expect(parseReviewMarkers("no markers")).toEqual({});
		expect(
			parseReviewMarkers(
				"<!-- ai-review:cost=abc -->\n<!-- ai-review:agents={not json} -->",
			),
		).toEqual({});
		expect(parseReviewMarkers('<!-- ai-review:agents={"r":5} -->')).toEqual({});
	});
});
