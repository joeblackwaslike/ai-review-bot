import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakeKv } from "./feedback/kv.fake.js";
import {
	acquireReviewClaim,
	releaseReviewClaim,
	renewReviewClaim,
} from "./review-claim.js";
import { interleaveBeforeWrite } from "./sandbox/interleave.fake.js";

const KEY = "review-claim:anthropic:o/r#1@abc1234";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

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
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(false);
	});

	it("lets a retry with the same runId take the claim again but refuses another runId", async () => {
		const kv = createFakeKv();
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(true);
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(true);
		expect(await acquireReviewClaim(kv, KEY, "run-b", 60)).toBe(false);
	});

	it("a same-runId re-acquire refreshes the TTL", async () => {
		const kv = createFakeKv();
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		vi.advanceTimersByTime(50_000);
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		vi.advanceTimersByTime(50_000);
		expect(await kv.get(KEY)).not.toBeNull();
	});

	describe("when another run takes over between read and write", () => {
		const takeOver = (inner: ReturnType<typeof createFakeKv>) => async () => {
			vi.advanceTimersByTime(61_000);
			await acquireReviewClaim(inner, KEY, "run-b", 60);
		};

		it("a stale release does not delete the new holder's claim", async () => {
			const inner = createFakeKv();
			await acquireReviewClaim(inner, KEY, "run-a", 60);
			const kv = interleaveBeforeWrite(inner, takeOver(inner));

			expect(await releaseReviewClaim(kv, KEY, "run-a")).toBe(false);
			expect(JSON.parse((await inner.get(KEY)) as string).runId).toBe("run-b");
		});

		it("a stale renew does not steal the new holder's claim", async () => {
			const inner = createFakeKv();
			await acquireReviewClaim(inner, KEY, "run-a", 60);
			const kv = interleaveBeforeWrite(inner, takeOver(inner));

			expect(await renewReviewClaim(kv, KEY, "run-a", 60)).toBe(false);
			expect(JSON.parse((await inner.get(KEY)) as string).runId).toBe("run-b");
		});
	});
});
