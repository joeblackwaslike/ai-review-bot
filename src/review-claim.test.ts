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

	it("stamps startedAt at acquisition time", async () => {
		vi.setSystemTime(new Date("2026-12-04T10:00:00.000Z"));
		const kv = createFakeKv();
		const before = Date.now();
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		const after = Date.now();
		const startedAt = Date.parse(
			JSON.parse((await kv.get(KEY)) as string).startedAt,
		);
		expect(startedAt).toBeGreaterThanOrEqual(before);
		expect(startedAt).toBeLessThanOrEqual(after);
	});

	it.each([
		0,
		-1,
		1.5,
		Number.NaN,
	])("refuses a TTL of %s before touching Redis, leaving an owned claim intact", async (ttl) => {
		const kv = createFakeKv();
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		const calls = [
			vi.spyOn(kv, "setNx"),
			vi.spyOn(kv, "eval"),
			vi.spyOn(kv, "set"),
			vi.spyOn(kv, "get"),
		];
		for (const options of [{}, { resume: true }]) {
			await expect(
				acquireReviewClaim(kv, KEY, "run-a", ttl, options),
			).rejects.toThrow(/TTL/);
		}
		await expect(renewReviewClaim(kv, KEY, "run-a", ttl)).rejects.toThrow(
			/TTL/,
		);
		for (const spy of calls) expect(spy).not.toHaveBeenCalled();
		expect(JSON.parse((await kv.get(KEY)) as string).runId).toBe("run-a");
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

	it("refuses the same runId by default, as an overlapping delivery would be", async () => {
		const kv = createFakeKv();
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(true);
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(false);
	});

	it("with resume, lets the same runId take its claim again but refuses another runId", async () => {
		const kv = createFakeKv();
		expect(await acquireReviewClaim(kv, KEY, "run-a", 60)).toBe(true);
		expect(
			await acquireReviewClaim(kv, KEY, "run-a", 60, { resume: true }),
		).toBe(true);
		expect(
			await acquireReviewClaim(kv, KEY, "run-b", 60, { resume: true }),
		).toBe(false);
	});

	it("with resume, acquires an absent claim and refuses a legacy value", async () => {
		const kv = createFakeKv();
		expect(
			await acquireReviewClaim(kv, KEY, "run-a", 60, { resume: true }),
		).toBe(true);
		await kv.set(KEY, "2026-12-04T00:00:00.000Z", 60);
		expect(
			await acquireReviewClaim(kv, KEY, "run-a", 60, { resume: true }),
		).toBe(false);
	});

	it("a resume re-acquire refreshes the TTL", async () => {
		const kv = createFakeKv();
		await acquireReviewClaim(kv, KEY, "run-a", 60);
		vi.advanceTimersByTime(50_000);
		await acquireReviewClaim(kv, KEY, "run-a", 60, { resume: true });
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
