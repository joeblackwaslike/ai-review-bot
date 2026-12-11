import { describe, expect, it } from "vitest";
import { fixtureId } from "./claims.js";
import { checkClean, checkRecall } from "./guard.js";
import { makeFixture, makeLabel, makeLabels, makeResult } from "./testkit.js";

const f = makeFixture([["a", "b"], ["c"]]);

describe("checkRecall", () => {
	it("suppressing a confirmed fixed claim in its first round fails", () => {
		const labels = makeLabels({ labels: [makeLabel("a", "fixed")] });
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["b"], suppressed: ["a"] }, { posted: ["c"] }]),
		);
		expect(r.failures).toContain(
			"confirmed fixed first-round claim a was suppressed",
		);
	});

	it("passes when nothing is suppressed", () => {
		const labels = makeLabels({ labels: [makeLabel("a", "fixed")] });
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a", "b"] }, { posted: ["c"] }]),
		);
		expect(r).toEqual({
			failures: [],
			warnings: [],
			unexpectedSuppression: [],
		});
	});

	it("suppressing a claim in allowedSuppression passes", () => {
		const labels = makeLabels({
			labels: [makeLabel("a", "fixed")],
			repeatPairs: [{ later: "c", earlier: "a", confirmed: true }],
			allowedSuppression: ["c"],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a", "b"] }, { posted: [], suppressed: ["c"] }]),
		);
		expect(r).toEqual({
			failures: [],
			warnings: [],
			unexpectedSuppression: [],
		});
	});

	it("an allowed suppression with no confirmed repeat pair fails", () => {
		const labels = makeLabels({
			repeatPairs: [{ later: "c", earlier: "a", confirmed: false }],
			allowedSuppression: ["c"],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a", "b"] }, { posted: [], suppressed: ["c"] }]),
		);
		expect(r.failures.some((x) => x.includes("allowed but not a repeat"))).toBe(
			true,
		);
	});

	it("suppressing any other claim is reported as unexpected and fails when its label is confirmed", () => {
		const labels = makeLabels({ labels: [makeLabel("b", "rejected")] });
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a"], suppressed: ["b"] }, { posted: ["c"] }]),
		);
		expect(r.unexpectedSuppression).toEqual(["b"]);
		expect(r.failures).toHaveLength(1);
		expect(r.warnings).toHaveLength(0);
	});

	it("the same failure on a provisional label is only a warning", () => {
		const labels = makeLabels({
			labels: [makeLabel("b", "rejected", { confirmed: false })],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a"], suppressed: ["b"] }, { posted: ["c"] }]),
		);
		expect(r.unexpectedSuppression).toEqual(["b"]);
		expect(r.failures).toHaveLength(0);
		expect(r.warnings).toHaveLength(1);
	});

	it("two similar claims in negativePairs both survive or the guard fails", () => {
		const base = makeLabels({ negativePairs: [{ a: "a", b: "b" }] });
		const ok = checkRecall(
			f,
			base,
			makeResult([{ posted: ["a", "b"] }, { posted: ["c"] }]),
		);
		expect(ok.failures).toEqual([]);
		const bad = checkRecall(
			f,
			base,
			makeResult([{ posted: ["a"], suppressed: ["b"] }, { posted: ["c"] }]),
		);
		expect(bad.failures.some((x) => x.includes("negative pair"))).toBe(true);
	});

	it("a negative-pair member suppressed as a repeat of a third claim passes only when attributed to it", () => {
		const labels = makeLabels({
			labels: [makeLabel("c", "rejected")],
			repeatPairs: [{ later: "c", earlier: "a", confirmed: true }],
			negativePairs: [{ a: "b", b: "c" }],
			allowedSuppression: ["c"],
		});
		const run = (matchedTo?: Record<string, string>) =>
			checkRecall(
				f,
				labels,
				makeResult([
					{ posted: ["a", "b"] },
					{
						posted: [],
						suppressed: ["c"],
						...(matchedTo === undefined ? {} : { matchedTo }),
					},
				]),
			).failures;
		expect(run({ c: "a" })).toEqual([]);
		expect(run({ c: "b" }).some((x) => x.includes("negative pair"))).toBe(true);
		expect(run().some((x) => x.includes("negative pair"))).toBe(true);
	});

	it("a negative-pair member held as a restatement of its partner fails", () => {
		const labels = makeLabels({
			repeatPairs: [{ later: "c", earlier: "a", confirmed: true }],
			negativePairs: [{ a: "b", b: "c" }],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([
				{ posted: ["a", "b"] },
				{ posted: [], held: ["c"], matchedTo: { c: "b" } },
			]),
		);
		expect(r.failures.some((x) => x.includes("negative pair"))).toBe(true);
	});

	it("only warns on a held claim whose confirmed label is not paired with its open entry", () => {
		const labels = makeLabels({ labels: [makeLabel("c", "rejected")] });
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a", "b"] }, { posted: [], held: ["c"] }]),
		);
		expect(r.failures).toEqual([]);
		expect(r.warnings).toEqual(["held c is not a confirmed repeat"]);
	});

	it("warns on a held claim that is not a confirmed repeat", () => {
		const r = checkRecall(
			f,
			makeLabels({}),
			makeResult([{ posted: ["a", "b"] }, { posted: [], held: ["c"] }]),
		);
		expect(r.failures).toEqual([]);
		expect(r.warnings).toEqual(["held c is not a confirmed repeat"]);
	});

	it("suppressing everything except confirmed fixed claims reports every other suppression as unexpected", () => {
		const labels = makeLabels({
			labels: [makeLabel("a", "fixed"), makeLabel("b", "rejected")],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([
				{ posted: ["a"], suppressed: ["b"] },
				{ posted: [], suppressed: ["c"] },
			]),
		);
		expect(r.unexpectedSuppression.sort()).toEqual(["b", "c"]);
	});

	it("a confirmed fixed later-round repeat in allowedSuppression passes when suppressed", () => {
		const labels = makeLabels({
			labels: [makeLabel("c", "fixed")],
			repeatPairs: [{ later: "c", earlier: "a", confirmed: true }],
			allowedSuppression: ["c"],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a", "b"] }, { posted: [], suppressed: ["c"] }]),
		);
		expect(r).toEqual({
			failures: [],
			warnings: [],
			unexpectedSuppression: [],
		});
	});

	it("a provisional fixed first-round claim being suppressed is only a warning", () => {
		const labels = makeLabels({
			labels: [makeLabel("a", "fixed", { confirmed: false })],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["b"], suppressed: ["a"] }, { posted: ["c"] }]),
		);
		expect(r.failures).toHaveLength(0);
		expect(r.warnings).toHaveLength(1);
	});

	it("a confirmed pair whose earlier claim is in the same round does not make a claim a repeat", () => {
		const labels = makeLabels({
			labels: [makeLabel("b", "fixed")],
			repeatPairs: [{ later: "b", earlier: "a", confirmed: true }],
		});
		const r = checkRecall(
			f,
			labels,
			makeResult([{ posted: ["a"], suppressed: ["b"] }, { posted: ["c"] }]),
		);
		expect(r.failures).toContain(
			"confirmed fixed first-round claim b was suppressed",
		);
	});
});

describe("checkClean", () => {
	const item = {
		skill: "s.md",
		title: "t",
		path: "a.ts",
		line: 1,
		severity: "high",
	};
	const tr = (posted: (typeof item)[]) => ({
		candidates: [],
		posted,
		usage: {},
	});

	it("names the clean fixture round that posted something", () => {
		const fx = makeFixture([["a"], ["b"]], { expect: { clean: true } });
		fx.rounds[0] = { ...fx.rounds[0], trace: tr([]) } as (typeof fx.rounds)[0];
		fx.rounds[1] = {
			...fx.rounds[1],
			trace: tr([item]),
		} as (typeof fx.rounds)[0];
		const r = checkClean([fx]);
		expect(r.violations).toEqual([`${fixtureId(fx)} round 1`]);
		expect(r.unchecked).toEqual([]);
	});

	it("reports a clean fixture with an untraced round as unchecked", () => {
		const fx = makeFixture([["a"], ["b"]], { expect: { clean: true } });
		fx.rounds[1] = { ...fx.rounds[1], trace: tr([]) } as (typeof fx.rounds)[0];
		expect(checkClean([fx])).toEqual({
			violations: [],
			unchecked: [fixtureId(fx)],
		});
	});

	it("reports a clean fixture with no trace as unchecked", () => {
		const fx = makeFixture([["a"]], { expect: { clean: true } });
		expect(checkClean([fx])).toEqual({
			violations: [],
			unchecked: [fixtureId(fx)],
		});
	});

	it("ignores clean fixtures that posted nothing and non-clean fixtures", () => {
		const clean = makeFixture([["a"]], { expect: { clean: true } });
		clean.rounds[0] = {
			...clean.rounds[0],
			trace: tr([]),
		} as (typeof clean.rounds)[0];
		const other = makeFixture([["a"]]);
		other.rounds[0] = {
			...other.rounds[0],
			trace: tr([item]),
		} as (typeof other.rounds)[0];
		expect(checkClean([clean, other])).toEqual({
			violations: [],
			unchecked: [],
		});
	});
});
