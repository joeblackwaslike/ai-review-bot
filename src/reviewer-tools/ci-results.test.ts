import { describe, expect, it } from "vitest";
import { type CiResultsResult, runCiResults } from "./ci-results.js";
import type { Annotation, CheckRunSummary, GithubPort } from "./github-port.js";

const none = { issues: [], truncated: false, omitted: 0 };

const run = (over: Partial<CheckRunSummary> = {}): CheckRunSummary => ({
	id: 1,
	name: "build",
	status: "completed",
	conclusion: "success",
	summary: "",
	...over,
});

function port(
	runs: CheckRunSummary[],
	annotations: Record<number, Annotation[]> = {},
): GithubPort {
	return {
		checkRuns: async () => ({ runs, total: runs.length }),
		annotations: async (id) => ({ items: annotations[id] ?? [], full: false }),
		closingIssues: async () => none,
		issue: async () => undefined,
	};
}

const failingRuns = (n: number): CheckRunSummary[] =>
	Array.from({ length: n }, (_, i) =>
		run({ id: i + 1, name: `r${i}`, conclusion: "failure" }),
	);

const ok = (r: unknown) => r as CiResultsResult;

describe("runCiResults", () => {
	it("returns an empty list when the commit has no check runs", async () => {
		const out = ok(await runCiResults(port([]), {}, "abc"));
		expect(out.runs).toEqual([]);
		expect(out.truncated).toBe(false);
	});

	it("lists a run that has not finished as pending", async () => {
		const out = ok(
			await runCiResults(
				port([run({ status: "in_progress", conclusion: null })]),
				{},
				"abc",
			),
		);
		expect(out.runs[0]?.status).toBe("pending");
		expect(out.runs[0]?.conclusion).toBeNull();
	});

	it("fetches annotations only for runs that did not succeed", async () => {
		const asked: number[] = [];
		const github: GithubPort = {
			...port([
				run({ id: 1 }),
				run({ id: 2, name: "lint", conclusion: "failure" }),
			]),
			annotations: async (id) => {
				asked.push(id);
				return {
					items: [
						{ path: "a.ts", startLine: 3, level: "failure", message: "m" },
					],
					full: false,
				};
			},
		};
		const out = ok(await runCiResults(github, {}, "abc"));
		expect(asked).toEqual([2]);
		expect(out.runs[0]?.name).toBe("lint");
		expect(out.items).toEqual([{ path: "a.ts", line: 3 }]);
	});

	it("puts failing runs before successful ones", async () => {
		const out = ok(
			await runCiResults(
				port([run({ id: 1 }), run({ id: 2, conclusion: "failure" })]),
				{},
				"abc",
			),
		);
		expect(out.runs.map((r) => r.conclusion)).toEqual(["failure", "success"]);
	});

	it("caps annotations at 30 with failures first and flags truncation", async () => {
		const many: Annotation[] = [
			...Array.from({ length: 25 }, (_, i) => ({
				path: "w.ts",
				startLine: i + 1,
				level: "warning" as const,
				message: "w",
			})),
			...Array.from({ length: 10 }, (_, i) => ({
				path: "f.ts",
				startLine: i + 1,
				level: "failure" as const,
				message: "f",
			})),
		];
		const out = ok(
			await runCiResults(
				port([run({ conclusion: "failure" })], { 1: many }),
				{},
				"abc",
			),
		);
		const shown = out.runs.flatMap((r) => r.annotations);
		expect(shown).toHaveLength(30);
		expect(shown.slice(0, 10).every((a) => a.level === "failure")).toBe(true);
		expect(out.truncated).toBe(true);
	});

	it("caps the summary at 1 KB and each annotation message at 300 characters", async () => {
		const out = ok(
			await runCiResults(
				port([run({ conclusion: "failure", summary: "s".repeat(5000) })], {
					1: [
						{
							path: "a.ts",
							startLine: 1,
							level: "failure",
							message: "m".repeat(900),
						},
					],
				}),
				{},
				"abc",
			),
		);
		expect(out.runs[0]?.summary.length).toBeLessThanOrEqual(1024);
		expect(out.runs[0]?.annotations[0]?.message.length).toBeLessThanOrEqual(
			300,
		);
	});

	it("queries the head commit by default and the given ref when one is passed", async () => {
		const seen: string[] = [];
		const github: GithubPort = {
			...port([]),
			checkRuns: async (ref) => {
				seen.push(ref);
				return { runs: [], total: 0 };
			},
		};
		await runCiResults(github, {}, "headsha");
		await runCiResults(github, { ref: "feature/x" }, "headsha");
		expect(seen).toEqual(["headsha", "feature/x"]);
	});

	it("rejects a ref that is not a plain git ref", async () => {
		const out = await runCiResults(port([]), { ref: "a b;c" }, "abc");
		expect(out).toMatchObject({ error: "bad_args" });
	});

	it("maps ref head to the head commit and rejects base, dot-dot and a leading dash", async () => {
		const seen: string[] = [];
		const github: GithubPort = {
			...port([]),
			checkRuns: async (ref) => {
				seen.push(ref);
				return { runs: [], total: 0 };
			},
		};
		await runCiResults(github, { ref: "head" }, "headsha");
		expect(seen).toEqual(["headsha"]);
		for (const ref of ["base", "a..b", "-x"]) {
			expect(await runCiResults(github, { ref }, "headsha")).toMatchObject({
				error: "bad_args",
			});
		}
		expect(seen).toEqual(["headsha"]);
	});

	it("fetches annotations for at most 10 failing runs and counts the rest as omitted", async () => {
		const asked: number[] = [];
		const github: GithubPort = {
			...port(failingRuns(12)),
			annotations: async (id) => {
				asked.push(id);
				return { items: [], full: false };
			},
		};
		const out = ok(await runCiResults(github, {}, "abc"));
		expect(asked).toHaveLength(10);
		expect(out.annotations_omitted).toBe(2);
		expect(out.runs.filter((r) => r.annotations_not_fetched)).toHaveLength(2);
	});

	it("skips annotation fetches once the signal is aborted", async () => {
		const controller = new AbortController();
		const asked: number[] = [];
		const github: GithubPort = {
			...port(failingRuns(5)),
			annotations: async (id) => {
				asked.push(id);
				controller.abort();
				return { items: [], full: false };
			},
		};
		await runCiResults(github, {}, "abc", controller.signal);
		expect(asked).toHaveLength(1);
	});

	it("reports a swallowed port failure with status and message only", async () => {
		const reports: string[] = [];
		const github: GithubPort = {
			...port([]),
			checkRuns: async () => {
				throw Object.assign(new Error("Resource not accessible"), {
					status: 403,
					request: { headers: { authorization: "token SECRET" } },
				});
			},
		};
		await runCiResults(github, {}, "abc", undefined, (d) => reports.push(d));
		expect(reports).toEqual(["403 Resource not accessible"]);
	});

	it("returns an unavailable result when the port throws", async () => {
		const github: GithubPort = {
			...port([]),
			checkRuns: async () => {
				throw new Error("403 Resource not accessible");
			},
		};
		const out = await runCiResults(github, {}, "abc");
		expect(out).toMatchObject({ unavailable: true, runs: [], items: [] });
	});

	it("keeps a run and drops its annotations when only the annotation call fails", async () => {
		const github: GithubPort = {
			...port([run({ conclusion: "failure" })]),
			annotations: async () => {
				throw new Error("boom");
			},
		};
		const out = ok(await runCiResults(github, {}, "abc"));
		expect(out.runs[0]?.annotations).toEqual([]);
		expect(out.runs[0]?.annotations_unavailable).toBe(true);
	});
});
