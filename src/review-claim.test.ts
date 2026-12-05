import { describe, expect, it } from "vitest";
import { createFakeKv } from "./feedback/kv.fake.js";
import {
	acquireReviewClaim,
	releaseReviewClaim,
	renewReviewClaim,
} from "./review-claim.js";

const KEY = "review-claim:anthropic:o/r#1@abc1234";

describe("review claim", () => {
	it("claim release is owner-checked", async () => {
		const kv = createFakeKv();
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(true);
		expect(await acquireReviewClaim(kv, KEY, "run-b", 60)).toBe(false);

		expect(await releaseReviewClaim(kv, KEY, "run-b")).toBe(false);
		expect(await kv.get(KEY)).not.toBeNull();

		expect(await releaseReviewClaim(kv, KEY, "run-a")).toBe(true);
		expect(await kv.get(KEY)).toBeNull();
	});

	it("stores runId and startedAt in the claim value", async () => {
		const kv = createFakeKv();
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		const value = JSON.parse((await kv.get(KEY)) as string);
		expect(value.runId).toBe("run-a");
		expect(Number.isNaN(Date.parse(value.startedAt))).toBe(false);
	});

	it("renews only for the owner and leaves a legacy value alone", async () => {
		const kv = createFakeKv();
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		expect(await renewReviewClaim(kv, KEY, "run-a", 60)).toBe(true);
		expect(await renewReviewClaim(kv, KEY, "run-b", 60)).toBe(false);

		await kv.set(KEY, "2026-12-04T00:00:00.000Z", 60);
		expect(await renewReviewClaim(kv, KEY, "run-a", 60)).toBe(false);
		expect(await releaseReviewClaim(kv, KEY, "run-a")).toBe(false);
	});
});
