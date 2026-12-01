import {
	chmodSync,
	existsSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("./adjudication/from-results.js", async (orig) => {
	const actual = await orig<typeof import("./adjudication/from-results.js")>();
	return {
		...actual,
		runResultsAdjudication: vi.fn(actual.runResultsAdjudication),
	};
});
vi.mock("./run-strategy.js", () => ({
	runStrategy: (s: { run: (i: unknown) => unknown }, i: unknown) => s.run(i),
}));

import { getConfigTree, resetConfigForTests } from "../config/load.js";
import { VerdictCache } from "./adjudication/cache.js";
import { runResultsAdjudication } from "./adjudication/from-results.js";
import { PROMPT_HASH, possibleFirstModels } from "./adjudication/judge.js";
import type { AdjudicationJudges } from "./adjudication/run.js";
import { claimKey, snapshotId } from "./adjudication/snapshot.js";
import { fixtureId } from "./claims.js";
import { defaultFixturesDir, runReplay } from "./command.js";
import { planHash } from "./experiment/plan.js";
import { samplePlan } from "./experiment/testkit.js";
import type { GhClient } from "./gh.js";
import type { ReplayPipeline } from "./pipeline.js";
import { strategyA } from "./strategies/a.js";
import { registerBuiltinStrategies } from "./strategies/index.js";
import {
	getStrategy,
	registerStrategy,
	resetStrategiesForTest,
} from "./strategy.js";
import { makeFixture, makeLabel, makeLabels } from "./testkit.js";

const failRename = vi.hoisted(() => ({ on: false }));
vi.mock("node:fs/promises", async (orig) => {
	const actual = await orig<typeof import("node:fs/promises")>();
	return {
		...actual,
		rename: (...a: Parameters<typeof actual.rename>) =>
			failRename.on
				? Promise.reject(new Error("rename boom"))
				: actual.rename(...a),
	};
});

const tmp = () => mkdtempSync(join(tmpdir(), "replay-"));

function seed(dir: string, labels = makeLabels()) {
	const f = makeFixture([["a", "b"], ["c"]]);
	const id = fixtureId(f);
	writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
	writeFileSync(
		join(dir, `${id}.labels.json`),
		JSON.stringify({ ...labels, fixtureId: id }),
	);
	return id;
}

function seedClean(dir: string, posted: number) {
	const f = makeFixture([["a"]], { expect: { clean: true } });
	const item = {
		skill: "s.md",
		title: "t",
		path: "a.ts",
		line: 1,
		severity: "high",
	};
	if (posted >= 0)
		f.rounds[0] = {
			...f.rounds[0],
			trace: { candidates: [], posted: posted ? [item] : [], usage: {} },
		} as (typeof f.rounds)[0];
	const id = fixtureId(f);
	writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
	writeFileSync(
		join(dir, `${id}.labels.json`),
		JSON.stringify({ ...makeLabels(), fixtureId: id }),
	);
	return id;
}

function collect() {
	const lines: string[] = [];
	return { lines, out: (s: string) => lines.push(s) };
}

const PR_URL = "https://github.com/o/r/pull/7";

function fakeClient(): GhClient {
	return {
		async rest<T>(route: string): Promise<T> {
			if (route.endsWith("/pulls/7"))
				return { user: { login: "me" }, base: { sha: "base" } } as T;
			return [] as T;
		},
		async graphql<T>(): Promise<T> {
			return {
				repository: {
					pullRequest: {
						reviewThreads: {
							nodes: [],
							pageInfo: { hasNextPage: false, endCursor: null },
						},
					},
				},
			} as T;
		},
	};
}

const recordArgs = [
	"--record",
	PR_URL,
	"--provider",
	"anthropic",
	"--bot",
	"bot[bot]",
];

describe("runReplay", () => {
	it("exits non-zero when a clean fixture posted something", async () => {
		const dir = tmp();
		const id = seedClean(dir, 1);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(1);
		expect(lines.join("\n")).toContain(`FAIL ${id} round 0`);
	});

	it("warns on a clean fixture with no trace and exits 0", async () => {
		const dir = tmp();
		const id = seedClean(dir, -1);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(0);
		expect(lines.join("\n")).toContain(
			`warning ${id}: clean fixture has no trace`,
		);
	});

	it("no flags replays every fixture in the directory and prints counts", async () => {
		const dir = tmp();
		const id = seed(dir);
		const { lines, out } = collect();
		const code = await runReplay([], { fixturesDir: dir, out });
		expect(code).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain(id);
		expect(text).toContain("replayed 1 fixture");
	});

	it("ignores .classes.json files in the fixtures directory", async () => {
		const dir = tmp();
		const id = seed(dir);
		writeFileSync(
			join(dir, `${id}.classes.json`),
			JSON.stringify({ records: [] }),
		);
		const { lines, out } = collect();
		const code = await runReplay([], { fixturesDir: dir, out });
		expect(code).toBe(0);
		expect(lines.join("\n")).toContain("replayed 1 fixture");
	});

	it("prints the false-positive class report when a classes file exists", async () => {
		const dir = tmp();
		const id = seed(
			dir,
			makeLabels({
				labels: [makeLabel("a", "rejected"), makeLabel("b", "rejected")],
			}),
		);
		const rec = (
			claimId: string,
			c: "filler" | "stale",
			x: "filler" | "stale" | "other",
		) => ({
			claimId,
			rules: c === "filler" ? ("filler" as const) : null,
			claude: c,
			codex: x,
			final: c === x ? c : "unadjudicated",
			reactionOnly: false,
		});
		writeFileSync(
			join(dir, `${id}.classes.json`),
			JSON.stringify({
				fixtureId: id,
				provisional: true,
				records: [rec("a", "filler", "filler"), rec("b", "stale", "other")],
			}),
		);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain("classified 1 of 2 first-seen rejected");
		expect(text).toMatch(/filler\s+1/);
		expect(text).toMatch(/stale\s+0/);
		expect(text).toContain("agreement 1 of 2");
		expect(text).toContain("rules vs models: 1 of 1");
		expect(text).toContain("unadjudicated 1");
		expect(text).toContain("provisional");
		expect(text).toMatch(
			/candidate retraction rule would remove 0 of \d+ filler, 0 other-rejected, 0 unadjudicated, 0 of \d+ fixed/,
		);
	});

	it("skips a classes file with no labels file and keeps it out of the report", async () => {
		const dir = tmp();
		const id = seed(
			dir,
			makeLabels({
				labels: [makeLabel("a", "rejected"), makeLabel("b", "rejected")],
			}),
		);
		const rec = (claimId: string) => ({
			claimId,
			rules: null,
			claude: "other",
			codex: "other",
			final: "other",
			reactionOnly: false,
		});
		writeFileSync(
			join(dir, `${id}.classes.json`),
			JSON.stringify({
				fixtureId: id,
				provisional: true,
				records: [rec("a"), rec("b")],
			}),
		);
		writeFileSync(
			join(dir, "ghost__r__9__anthropic.classes.json"),
			JSON.stringify({
				fixtureId: "ghost__r__9__anthropic",
				provisional: true,
				records: [rec("x"), rec("y"), rec("z")],
			}),
		);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain(
			"ghost__r__9__anthropic.classes.json: skipped: no labels file",
		);
		expect(text).toContain("classified 2 of 2 first-seen rejected");
	});

	it("prints no filter margin when there are no classes files", async () => {
		const dir = tmp();
		seed(dir);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(0);
		expect(lines.join("\n")).not.toContain("candidate retraction rule");
	});

	it("prints the adaptive report after the filter margin when a fixture has a trace", async () => {
		const dir = tmp();
		const id = seed(
			dir,
			makeLabels({
				labels: [makeLabel("a", "rejected"), makeLabel("b", "rejected")],
			}),
		);
		const fixturePath = join(dir, `${id}.json`);
		const f = JSON.parse(readFileSync(fixturePath, "utf8"));
		const item = {
			skill: "code-reviewer.md",
			title: "x",
			path: "a.ts",
			line: 1,
			severity: "P2",
		};
		f.rounds[0].trace = { candidates: [item], posted: [item], usage: {} };
		writeFileSync(fixturePath, JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.classes.json`),
			JSON.stringify({ fixtureId: id, provisional: true, records: [] }),
		);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(0);
		const text = lines.join("\n");
		expect(text).toContain("adaptive limits");
		expect(text.indexOf("adaptive limits")).toBeGreaterThan(
			text.indexOf("candidate retraction rule"),
		);
		expect(text.indexOf("adaptive limits")).toBeLessThan(
			text.indexOf("replayed 1 fixture"),
		);
	});

	it("counts a cached adjudication verdict from the configured directory in the adaptive report", async () => {
		const dir = tmp();
		const f = makeFixture([["a", "b"], ["c", "d"], ["e"]]);
		const id = fixtureId(f);
		const rejected = (claimId: string, at: string) =>
			makeLabel(claimId, "rejected", { evidence: [`${at}|no`] });
		const items = Array.from({ length: 8 }, (_, i) => ({
			skill: "code-reviewer.md",
			title: `unrelated nit number ${i}`,
			path: `src/n${i}.ts`,
			line: 5,
			severity: "P3",
		}));
		f.rounds[2] = {
			...f.rounds[2],
			trace: { candidates: items, posted: [], usage: {} },
		} as (typeof f.rounds)[0];
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({
				...makeLabels({
					labels: [
						rejected("a", "2026-01-01T11:00:00Z"),
						rejected("b", "2026-01-01T11:00:00Z"),
						rejected("c", "2026-01-02T13:00:00Z"),
						rejected("d", "2026-01-02T13:00:00Z"),
					],
				}),
				fixtureId: id,
			}),
		);
		const cacheDir = join(dir, "cache");
		const verdict = {
			verdict: "not-real" as const,
			scope: null,
			reason: "r",
			first: {
				family: "anthropic" as const,
				model: possibleFirstModels(f.provider)[0] as string,
				promptHash: PROMPT_HASH,
			},
			second: null,
			secondVerdict: null,
			status: "single-family" as const,
		};
		const cache = new VerdictCache(cacheDir);
		cache.put(
			snapshotId(f),
			claimKey({ path: "src/n7.ts", title: "unrelated nit number 7" }),
			verdict,
		);
		cache.put(
			snapshotId(f),
			claimKey({ path: "src/n6.ts", title: "unrelated nit number 6" }),
			{ ...verdict, first: { ...verdict.first, promptHash: "stale" } },
		);
		const run = async (adjudicationDir: string) => {
			const { lines, out } = collect();
			await runReplay([], { fixturesDir: dir, out, adjudicationDir });
			return lines.join("\n");
		};
		const seeded = await run(cacheDir);
		const empty = await run(join(dir, "empty-cache"));
		expect(seeded).toMatch(
			/would remove 0 labelled-real[^,]*, 1 rejected, 7 unjoined/,
		);
		expect(empty).toMatch(
			/would remove 0 labelled-real[^,]*, 0 rejected, 8 unjoined/,
		);
	});

	it("prints no adaptive report when no fixture has a trace", async () => {
		const dir = tmp();
		seed(dir);
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(0);
		expect(lines.join("\n")).not.toContain("adaptive limits");
	});

	it("exits 1 when the guard has a failure and 0 when only warnings", async () => {
		const suppressA: ReplayPipeline = ({ claims }) => ({
			posted: claims.filter((c) => c.id !== "a").map((c) => c.id),
			suppressed: claims.filter((c) => c.id === "a").map((c) => c.id),
		});
		const { out } = collect();

		const failDir = tmp();
		seed(
			failDir,
			makeLabels({ labels: [makeLabel("a", "rejected", { confirmed: true })] }),
		);
		expect(
			await runReplay([], { fixturesDir: failDir, out, pipeline: suppressA }),
		).toBe(1);

		const warnDir = tmp();
		seed(
			warnDir,
			makeLabels({
				labels: [makeLabel("a", "rejected", { confirmed: false })],
			}),
		);
		expect(
			await runReplay([], { fixturesDir: warnDir, out, pipeline: suppressA }),
		).toBe(0);
	});

	it("--record writes the fixture and a proposed labels file with the fake client", async () => {
		const dir = tmp();
		const { out } = collect();
		const code = await runReplay(recordArgs, {
			client: fakeClient(),
			fixturesDir: dir,
			out,
		});
		expect(code).toBe(0);
		const id = "o__r__7__anthropic";
		expect(existsSync(join(dir, `${id}.json`))).toBe(true);
		const labels = JSON.parse(
			readFileSync(join(dir, `${id}.labels.json`), "utf8"),
		);
		expect(labels.fixtureId).toBe(id);
		expect(labels.provisional).toBe(true);
	});

	it("--record does not overwrite a labels file that has confirmed entries", async () => {
		const dir = tmp();
		const { out } = collect();
		const id = "o__r__7__anthropic";
		const confirmed = makeLabels({
			fixtureId: id,
			labels: [makeLabel("r0:c1:0", "fixed")],
		});
		const path = join(dir, `${id}.labels.json`);
		writeFileSync(path, JSON.stringify(confirmed));
		const before = readFileSync(path, "utf8");
		const code = await runReplay(recordArgs, {
			client: fakeClient(),
			fixturesDir: dir,
			out,
		});
		expect(code).toBe(0);
		expect(readFileSync(path, "utf8")).toBe(before);
		expect(existsSync(join(dir, `${id}.labels.proposed.json`))).toBe(true);
	});

	it("unknown flag prints usage and exits 2", async () => {
		const { lines, out } = collect();
		const code = await runReplay(["--bogus"], { fixturesDir: tmp(), out });
		expect(code).toBe(2);
		const text = lines.join("\n");
		expect(text).toContain("Usage");
		expect(text).toContain("ai-review replay");
		expect(text).toContain("--record");
		expect(text).toContain("--fixtures");
	});

	it("--record without provider and bot exits 2", async () => {
		const { out } = collect();
		const code = await runReplay(["--record", PR_URL], {
			client: fakeClient(),
			fixturesDir: tmp(),
			out,
		});
		expect(code).toBe(2);
	});

	it("--reviewer gemini records a fixture holding both fields", async () => {
		const dir = tmp();
		const { out } = collect();
		const code = await runReplay(
			["--record", PR_URL, "--reviewer", "gemini", "--bot", "bot[bot]"],
			{ client: fakeClient(), fixturesDir: dir, out },
		);
		expect(code).toBe(0);
		const name = readdirSync(dir).find((n) => /__gemini\.json$/.test(n));
		expect(name).toBeDefined();
		const f = JSON.parse(readFileSync(join(dir, name as string), "utf8"));
		expect(f.reviewer).toBe("gemini");
		expect(f.provider).toBe("gemini");
	});

	it("--provider openai records reviewer codex and keeps the legacy provider", async () => {
		const dir = tmp();
		const { out } = collect();
		const code = await runReplay(
			["--record", PR_URL, "--provider", "openai", "--bot", "bot[bot]"],
			{ client: fakeClient(), fixturesDir: dir, out },
		);
		expect(code).toBe(0);
		const name = readdirSync(dir).find((n) => /__openai\.json$/.test(n));
		const f = JSON.parse(readFileSync(join(dir, name as string), "utf8"));
		expect(f.reviewer).toBe("codex");
		expect(f.provider).toBe("openai");
	});

	it("--reviewer and --provider together exit 2", async () => {
		const { out } = collect();
		const code = await runReplay(
			[
				"--record",
				PR_URL,
				"--reviewer",
				"claude",
				"--provider",
				"anthropic",
				"--bot",
				"bot[bot]",
			],
			{ client: fakeClient(), fixturesDir: tmp(), out },
		);
		expect(code).toBe(2);
	});

	it("a fixture with no labels file exits 1", async () => {
		const dir = tmp();
		const f = makeFixture([["a"]]);
		writeFileSync(join(dir, `${fixtureId(f)}.json`), JSON.stringify(f));
		const { lines, out } = collect();
		expect(await runReplay([], { fixturesDir: dir, out })).toBe(1);
		expect(lines.join("\n")).toContain("missing");
	});

	it("an empty or missing fixtures dir exits 1 with a hint", async () => {
		for (const dir of [tmp(), join(tmp(), "nope")]) {
			const { lines, out } = collect();
			expect(await runReplay([], { fixturesDir: dir, out })).toBe(1);
			expect(lines.join("\n")).toContain(
				`no fixtures found in ${dir}; record some with --record`,
			);
		}
	});

	it("--record reports a failing client without throwing", async () => {
		const dir = tmp();
		const { lines, out } = collect();
		const client: GhClient = {
			async rest() {
				throw new Error("HTTP 502 boom");
			},
			async graphql() {
				throw new Error("unused");
			},
		};
		const code = await runReplay(recordArgs, { client, fixturesDir: dir, out });
		expect(code).toBe(1);
		expect(lines.join("\n")).toContain("record failed: HTTP 502 boom");
	});

	it("--record refuses to touch a corrupt existing labels file", async () => {
		const dir = tmp();
		const { lines, out } = collect();
		const path = join(dir, "o__r__7__anthropic.labels.json");
		writeFileSync(path, "{not json");
		const code = await runReplay(recordArgs, {
			client: fakeClient(),
			fixturesDir: dir,
			out,
		});
		expect(code).toBe(1);
		expect(lines.join("\n")).toMatch(/record failed: .*labels\.json/);
		expect(readFileSync(path, "utf8")).toBe("{not json");
	});
});

describe("runReplay live and record flags", () => {
	const item = {
		skill: "s.md",
		title: "t",
		path: "a.ts",
		line: 1,
		severity: "high",
	};
	const stubStrategy = (
		posted: number,
		estimate: () => number,
		onRun: () => void = () => {},
	) => {
		resetStrategiesForTest();
		registerStrategy({
			name: "a",
			version: "1",
			needsCheckout: false,
			estimateCost: estimate,
			run: async () => {
				onRun();
				return {
					findings: [],
					candidates: [],
					posted: Array.from({ length: posted }, () => item),
					usage: {},
					toolCalls: [],
					agentReviews: [],
					wallMs: 0,
				};
			},
		});
	};
	afterEach(() => resetStrategiesForTest());
	type Wiring = NonNullable<Parameters<typeof runReplay>[1]>["liveWiring"];
	const fetchOnly = (() => ({
		fetchDiff: async () => ({ diff: "d", files: [], approximate: false }),
	})) as unknown as Wiring;
	const wiringFor = (n: number) => {
		stubStrategy(n, () => 0);
		return fetchOnly;
	};

	function seedLive(dir: string, clean: boolean) {
		const f = makeFixture([["a"]], clean ? { expect: { clean: true } } : {});
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f, null, 2));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({ ...makeLabels(), fixtureId: id }),
		);
		return { id, path: join(dir, `${id}.json`) };
	}

	it("--save-trace writes the trace deterministically", async () => {
		const dir = tmp();
		const { path } = seedLive(dir, false);
		const run = () =>
			runReplay(["--live", "--save-trace"], {
				fixturesDir: dir,
				out: () => {},
				client: fakeClient(),
				liveWiring: wiringFor(1),
			});
		expect(await run()).toBe(0);
		const first = readFileSync(path, "utf8");
		const round = JSON.parse(first).rounds[0];
		expect(Object.keys(round).at(-1)).toBe("trace");
		expect(Object.keys(round.trace)).toEqual(["candidates", "posted", "usage"]);
		expect(round.trace.posted).toHaveLength(1);
		expect(first.endsWith("}\n")).toBe(true);
		await run();
		expect(readFileSync(path, "utf8")).toBe(first);
	});

	it("resolves the real built-in strategy a when --strategy is absent", async () => {
		resetStrategiesForTest();
		const dir = tmp();
		seedLive(dir, false);
		const estimate = vi.spyOn(strategyA, "estimateCost").mockReturnValue(0);
		const run = vi.spyOn(strategyA, "run").mockResolvedValue({
			findings: [],
			candidates: [],
			posted: [],
			usage: {},
			toolCalls: [],
			agentReviews: [],
			wallMs: 0,
		});
		expect(
			await runReplay(["--live"], {
				fixturesDir: dir,
				out: () => {},
				client: fakeClient(),
				liveWiring: fetchOnly,
			}),
		).toBe(0);
		expect(estimate).toHaveBeenCalled();
		expect(run).toHaveBeenCalledTimes(1);
		estimate.mockRestore();
		run.mockRestore();
	});

	it("leaves the fixture untouched without --save-trace", async () => {
		const dir = tmp();
		const { path } = seedLive(dir, false);
		const before = readFileSync(path, "utf8");
		await runReplay(["--live"], {
			fixturesDir: dir,
			out: () => {},
			client: fakeClient(),
			liveWiring: wiringFor(1),
		});
		expect(readFileSync(path, "utf8")).toBe(before);
	});

	it("fails a clean fixture that would post, passes one that posts nothing", async () => {
		const dir = tmp();
		const { id } = seedLive(dir, true);
		const { lines, out } = collect();
		const base = { fixturesDir: dir, client: fakeClient() };
		expect(
			await runReplay(["--live"], { ...base, out, liveWiring: wiringFor(1) }),
		).toBe(1);
		expect(lines).toContain(
			`FAIL ${id} round 0: clean fixture would post 1 findings`,
		);
		expect(
			await runReplay(["--live"], {
				...base,
				out: () => {},
				liveWiring: wiringFor(0),
			}),
		).toBe(0);
	});

	it("exits 1 and reports the estimated total spend, failing round included, when the strategy throws mid-run", async () => {
		const dir = tmp();
		const f = makeFixture([["a"], ["b"]]);
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f, null, 2));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({ ...makeLabels(), fixtureId: id }),
		);
		let runs = 0;
		stubStrategy(
			0,
			() => 1,
			() => {
				if (++runs === 2) throw new Error("model exploded");
			},
		);
		const { lines, out } = collect();
		expect(
			await runReplay(["--live"], {
				fixturesDir: dir,
				out,
				client: fakeClient(),
				liveWiring: fetchOnly,
			}),
		).toBe(1);
		expect(lines).toContain(
			`live failed for ${id}: a round 1: model exploded (estimated spend $2.00 across fixtures, counting the failed round at its estimate; the real spend can be higher)`,
		);
		expect(lines).toContain("spent $2.00 of cap $5.00 (estimated)");
	});

	it("exits 1 with one line when a cost estimate is invalid, reviewing nothing", async () => {
		const dir = tmp();
		const { id } = seedLive(dir, false);
		const { lines, out } = collect();
		let reviews = 0;
		stubStrategy(
			0,
			() => Number.NaN,
			() => reviews++,
		);
		const wiring = fetchOnly;
		expect(
			await runReplay(["--live"], {
				fixturesDir: dir,
				out,
				client: fakeClient(),
				liveWiring: wiring,
			}),
		).toBe(1);
		expect(lines).toContain(
			`live failed for ${id}: round 0: invalid cost estimate NaN`,
		);
		expect(reviews).toBe(0);
	});

	describe("--as", () => {
		afterEach(() => {
			vi.unstubAllEnvs();
			resetConfigForTests();
		});
		const base = (dir: string, extra: object = {}) => ({
			fixturesDir: dir,
			out: () => {},
			client: fakeClient(),
			liveWiring: fetchOnly,
			...extra,
		});
		const misuse = async (args: string[]) => {
			const { lines, out } = collect();
			const code = await runReplay(args, {
				fixturesDir: tmp(),
				out,
				client: fakeClient(),
			});
			return { code, text: lines.join("\n") };
		};

		it.each([
			["--as without --live", ["--as", "claude"]],
			["--as with --save-trace", ["--live", "--as", "claude", "--save-trace"]],
			[
				"--as with --record",
				[
					"--live",
					"--as",
					"claude",
					"--record",
					"https://github.com/o/r/pull/1",
				],
			],
			["--as with --seeds", ["--seeds", "--as", "gemini"]],
			["--as with --seeds --check", ["--seeds", "--check", "--as", "gemini"]],
			["--as with --seeds --plan", ["--seeds", "--plan", "--as", "gemini"]],
			["--as with --experiment run", ["--experiment", "run", "--as", "gemini"]],
			[
				"--as with --experiment score",
				["--experiment", "score", "--as", "gemini"],
			],
			["--as with --adjudicate", ["--adjudicate", "x", "--as", "claude"]],
			[
				"--as with --investigate-join",
				["--investigate-join", "x", "--as", "claude"],
			],
			["--as with --experiment", ["--experiment", "plan", "--as", "claude"]],
			["--as with an empty value", ["--live", "--as", ""]],
			["--as with no value", ["--live", "--as"]],
		])("exits 2 for %s", async (_name, args) => {
			expect((await misuse(args)).code).toBe(2);
		});

		it("exits 2 for an unknown reviewer id and lists the known ones", async () => {
			const dir = tmp();
			seedLive(dir, false);
			const { lines, out } = collect();
			const code = await runReplay(
				["--live", "--as", "nope"],
				base(dir, { out }),
			);
			expect(code).toBe(2);
			const text = lines.join("\n");
			expect(text).toContain("nope");
			expect(text).toContain("claude");
			expect(text).toContain("gemini");
		});

		it("exits 1 naming the missing key and spends nothing", async () => {
			vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "");
			const dir = tmp();
			seedLive(dir, false);
			let runs = 0;
			let estimates = 0;
			stubStrategy(
				0,
				() => ++estimates,
				() => runs++,
			);
			const { lines, out } = collect();
			const code = await runReplay(
				["--live", "--as", "gemini"],
				base(dir, { out }),
			);
			vi.unstubAllEnvs();
			expect(code).toBe(1);
			expect(lines.join("\n")).toContain("GOOGLE_GENERATIVE_AI_API_KEY");
			expect([runs, estimates]).toEqual([0, 0]);
		});

		it("runs a reviewer configured enabled: false, hands the strategy the --as id and names both reviewers", async () => {
			vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "k");
			vi.stubEnv("AI_REVIEW_REVIEWERS__GEMINI__ENABLED", "false");
			resetConfigForTests();
			expect(getConfigTree().reviewers.gemini?.enabled).toBe(false);
			const dir = tmp();
			const { id } = seedLive(dir, false);
			const seen: (string | undefined)[] = [];
			resetStrategiesForTest();
			registerStrategy({
				name: "a",
				version: "1",
				needsCheckout: false,
				estimateCost: (i) => {
					seen.push(i.asReviewer);
					return 0;
				},
				run: async (i) => {
					seen.push(i.asReviewer);
					return {
						findings: [],
						candidates: [],
						posted: [],
						usage: {},
						toolCalls: [],
						agentReviews: [],
						wallMs: 0,
					};
				},
			});
			const { lines, out } = collect();
			const code = await runReplay(
				["--live", "--as", "gemini", "--reviewer", "claude"],
				base(dir, { out }),
			);
			vi.unstubAllEnvs();
			expect(code).toBe(0);
			expect(new Set(seen)).toEqual(new Set(["gemini"]));
			expect(lines).toContain(`live ${id} as gemini (fixture reviewer claude)`);
		});

		it("still filters fixtures by --reviewer", async () => {
			vi.stubEnv("GOOGLE_GENERATIVE_AI_API_KEY", "k");
			const dir = tmp();
			seedLive(dir, false);
			let runs = 0;
			stubStrategy(
				0,
				() => 0,
				() => runs++,
			);
			await runReplay(
				["--live", "--as", "gemini", "--reviewer", "codex"],
				base(dir),
			);
			vi.unstubAllEnvs();
			expect(runs).toBe(0);
		});

		it("leaves asReviewer unset without --as", async () => {
			const dir = tmp();
			seedLive(dir, false);
			const seen: unknown[] = [];
			resetStrategiesForTest();
			registerStrategy({
				name: "a",
				version: "1",
				needsCheckout: false,
				estimateCost: (i) => {
					seen.push(i.asReviewer);
					return 0;
				},
				run: async () => ({
					findings: [],
					candidates: [],
					posted: [],
					usage: {},
					toolCalls: [],
					agentReviews: [],
					wallMs: 0,
				}),
			});
			await runReplay(["--live"], base(dir));
			expect(seen).toEqual([undefined]);
		});
	});

	describe("a clean fixture the cost cap cut short", () => {
		const costly = (n: number) => {
			stubStrategy(n, () => 1);
			return fetchOnly;
		};
		const seedTwoRounds = (dir: string) => {
			const f = makeFixture([["a"], ["b"]], { expect: { clean: true } });
			const id = fixtureId(f);
			writeFileSync(join(dir, `${id}.json`), JSON.stringify(f, null, 2));
			writeFileSync(
				join(dir, `${id}.labels.json`),
				JSON.stringify({ ...makeLabels(), fixtureId: id }),
			);
			return id;
		};
		const run = (maxCost: string, posted: number) => {
			const dir = tmp();
			const id = seedTwoRounds(dir);
			const { lines, out } = collect();
			return runReplay(["--live", "--max-cost", maxCost], {
				fixturesDir: dir,
				out,
				client: fakeClient(),
				liveWiring: costly(posted),
			}).then((code) => ({ code, lines, id }));
		};

		it("warns when the cap stops it before the first round", async () => {
			const { code, lines, id } = await run("0.5", 0);
			expect(code).toBe(1);
			expect(lines).toContain(
				`UNCHECKED ${id}: cost cap stopped before round 0 (0 of 2 rounds replayed)`,
			);
		});

		it("warns when the cap stops it after a clean first round", async () => {
			const { code, lines, id } = await run("1.5", 0);
			expect(code).toBe(1);
			expect(lines).toContain(
				`UNCHECKED ${id}: cost cap stopped before round 1 (1 of 2 rounds replayed)`,
			);
		});

		it("still fails when a replayed round posts", async () => {
			const { code, lines, id } = await run("1.5", 1);
			expect(code).toBe(1);
			expect(lines).toContain(
				`FAIL ${id} round 0: clean fixture would post 1 findings`,
			);
		});

		it("says nothing extra when every selected round ran", async () => {
			const { code, lines } = await run("5", 0);
			expect(code).toBe(0);
			expect(lines.some((l) => l.startsWith("UNCHECKED"))).toBe(false);
		});
	});

	it("passes a non-clean fixture that posts findings", async () => {
		const dir = tmp();
		seedLive(dir, false);
		expect(
			await runReplay(["--live"], {
				fixturesDir: dir,
				out: () => {},
				client: fakeClient(),
				liveWiring: wiringFor(2),
			}),
		).toBe(0);
	});

	it("--record sets heldOut and expect only when asked", async () => {
		const flagged = tmp();
		expect(
			await runReplay(
				[...recordArgs, "--held-out", "--expect-clean", "--fixtures", flagged],
				{ client: fakeClient(), out: () => {} },
			),
		).toBe(0);
		const plain = tmp();
		expect(
			await runReplay([...recordArgs, "--fixtures", plain], {
				client: fakeClient(),
				out: () => {},
			}),
		).toBe(0);
		const read = (d: string) =>
			JSON.parse(
				readFileSync(
					join(
						d,
						readdirSync(d).find(
							(n) => n.endsWith(".json") && !n.includes(".labels."),
						) as string,
					),
					"utf8",
				),
			);
		expect(read(flagged).heldOut).toBe(true);
		expect(read(flagged).expect).toEqual({ clean: true });
		expect("heldOut" in read(plain)).toBe(false);
		expect("expect" in read(plain)).toBe(false);
	});

	it("cleans up the temp file when the write fails", async () => {
		const dir = tmp();
		const { path } = seedLive(dir, false);
		failRename.on = true;
		try {
			await expect(
				runReplay(["--live", "--save-trace"], {
					fixturesDir: dir,
					out: () => {},
					client: fakeClient(),
					liveWiring: wiringFor(1),
				}),
			).rejects.toThrow("rename boom");
		} finally {
			failRename.on = false;
		}
		expect(existsSync(`${path}.tmp`)).toBe(false);
	});

	it("keeps the fixture file mode when saving a trace", async () => {
		const dir = tmp();
		const { path } = seedLive(dir, false);
		chmodSync(path, 0o640);
		await runReplay(["--live", "--save-trace"], {
			fixturesDir: dir,
			out: () => {},
			client: fakeClient(),
			liveWiring: wiringFor(1),
		});
		expect(statSync(path).mode & 0o777).toBe(0o640);
	});

	it("--rounds 1 writes the last round and leaves an earlier trace alone", async () => {
		const dir = tmp();
		const f = makeFixture([["a"], ["b"]]);
		const old = {
			candidates: [],
			posted: [],
			usage: { "s.md": { promptTokens: 1, completionTokens: 1 } },
		};
		f.rounds[0] = { ...f.rounds[0], trace: old } as (typeof f.rounds)[0];
		const id = fixtureId(f);
		const path = join(dir, `${id}.json`);
		writeFileSync(path, JSON.stringify(f, null, 2));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({ ...makeLabels(), fixtureId: id }),
		);
		await runReplay(["--live", "--rounds", "1", "--save-trace"], {
			fixturesDir: dir,
			out: () => {},
			client: fakeClient(),
			liveWiring: wiringFor(1),
		});
		const rounds = JSON.parse(readFileSync(path, "utf8")).rounds;
		expect(rounds[0].trace).toEqual(old);
		expect(rounds[1].trace.posted).toHaveLength(1);
	});

	describe("tool loop measurement", () => {
		const agentRun = {
			skillPath: "skills/code-reviewer.md",
			steps: 4,
			modelMs: [10],
			toolMs: [5],
			calls: { read_file: { n: 2, ms: 3, bytes: 9, errors: 0 } },
			retries: 0,
			findings: 1,
			cited: 1,
			unverified: 0,
		};
		const stubToolLoop = (needsCheckout: boolean) => {
			resetStrategiesForTest();
			registerStrategy({
				name: "tool-loop",
				version: "1",
				needsCheckout,
				estimateCost: () => 0,
				run: async () => ({
					findings: [{ title: "t", path: "a.ts", line: 1 }],
					candidates: [],
					posted: [],
					usage: {},
					toolCalls: [],
					agentReviews: [],
					agentRuns: [agentRun],
					wallMs: 0,
				}),
			});
		};
		const withCheckout = (async (
			_opts: unknown,
			fn: (h: unknown) => Promise<unknown>,
		) => fn({ path: "/x", baseSha: "b", headSha: "h" })) as never;

		it("refuses a strategy that needs a checkout unless --allow-checkout is given", async () => {
			const dir = tmp();
			seedLive(dir, false);
			stubToolLoop(true);
			const { lines, out } = collect();
			expect(
				await runReplay(["--live", "--strategy", "tool-loop"], {
					fixturesDir: dir,
					out,
					client: fakeClient(),
					liveWiring: fetchOnly,
				}),
			).toBe(2);
			expect(lines.join("\n")).toContain("--allow-checkout");
		});

		it("rejects --allow-checkout and --save-run without --live", async () => {
			const { out } = collect();
			expect(await runReplay(["--allow-checkout"], { out })).toBe(2);
			expect(await runReplay(["--save-run", "x.json"], { out })).toBe(2);
		});

		it("prints the agent_run table and saves the findings of each round with --save-run", async () => {
			const dir = tmp();
			const { id } = seedLive(dir, false);
			stubToolLoop(true);
			const runFile = join(dir, "run.json");
			const { lines, out } = collect();
			const wiring = (() => ({
				fetchDiff: async () => ({ diff: "d", files: [], approximate: false }),
				withCheckout,
			})) as unknown as Wiring;
			expect(
				await runReplay(
					[
						"--live",
						"--strategy",
						"tool-loop",
						"--allow-checkout",
						"--save-run",
						runFile,
					],
					{ fixturesDir: dir, out, client: fakeClient(), liveWiring: wiring },
				),
			).toBe(0);
			const table = lines.join("\n");
			expect(table).toContain("agent_run");
			expect(table).toMatch(/tool-loop\s+1\s+4\s+10ms\s+5ms/);
			expect(JSON.parse(readFileSync(runFile, "utf8"))).toEqual({
				strategy: "tool-loop",
				complete: true,
				meta: { strategy: "tool-loop", model: [], as: null },
				checkoutUnavailable: [],
				rounds: [
					{
						fixtureId: id,
						round: 0,
						findings: [{ title: "t", path: "a.ts", line: 1 }],
						toolsAborted: false,
					},
				],
			});
		});

		it("keeps the rounds finished before a later fixture fails when --save-run is set", async () => {
			const dir = tmp();
			const { id } = seedLive(dir, false);
			const second = makeFixture([["a"]], { pull: 2 });
			const secondId = fixtureId(second);
			writeFileSync(join(dir, `${secondId}.json`), JSON.stringify(second));
			writeFileSync(
				join(dir, `${secondId}.labels.json`),
				JSON.stringify({ ...makeLabels(), fixtureId: secondId }),
			);
			resetStrategiesForTest();
			let calls = 0;
			registerStrategy({
				name: "tool-loop",
				version: "1",
				needsCheckout: false,
				estimateCost: () => 0,
				run: async () => {
					calls++;
					if (calls > 1) throw new Error("boom");
					return {
						findings: [{ title: "kept", path: "a.ts", line: 1 }],
						candidates: [],
						posted: [],
						usage: {},
						toolCalls: [],
						agentReviews: [],
						wallMs: 0,
					};
				},
			});
			const runFile = join(dir, "run.json");
			const { lines, out } = collect();
			expect(
				await runReplay(
					["--live", "--strategy", "tool-loop", "--save-run", runFile],
					{
						fixturesDir: dir,
						out,
						client: fakeClient(),
						liveWiring: fetchOnly,
					},
				),
			).toBe(1);
			expect(lines.join("\n")).toContain("live failed for");
			const saved = JSON.parse(readFileSync(runFile, "utf8"));
			expect(
				saved.rounds.map((r: { fixtureId: string }) => r.fixtureId),
			).toEqual([id]);
			expect(saved.rounds[0].findings[0].title).toBe("kept");
		});

		it("writes --save-run atomically so a failed rename leaves the previous file intact", async () => {
			const dir = tmp();
			seedLive(dir, false);
			stubToolLoop(false);
			const runFile = join(dir, "run.json");
			writeFileSync(runFile, '{"strategy":"tool-loop","rounds":[]}');
			failRename.on = true;
			try {
				await expect(
					runReplay(
						["--live", "--strategy", "tool-loop", "--save-run", runFile],
						{
							fixturesDir: dir,
							out: () => {},
							client: fakeClient(),
							liveWiring: fetchOnly,
						},
					),
				).rejects.toThrow("rename boom");
			} finally {
				failRename.on = false;
			}
			expect(readFileSync(runFile, "utf8")).toBe(
				'{"strategy":"tool-loop","rounds":[]}',
			);
			expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(false);
		});

		describe("a run stopped by cost", () => {
			const twoFixtures = (dir: string) => {
				const { id } = seedLive(dir, false);
				const second = makeFixture([["a"]], { pull: 2 });
				const secondId = fixtureId(second);
				writeFileSync(join(dir, `${secondId}.json`), JSON.stringify(second));
				writeFileSync(
					join(dir, `${secondId}.labels.json`),
					JSON.stringify({ ...makeLabels(), fixtureId: secondId }),
				);
				return { id, secondId };
			};
			const strategyWith = (
				extra: { actualCostUsd?: () => number | undefined },
				ran: string[],
			) => {
				resetStrategiesForTest();
				registerStrategy({
					name: "tool-loop",
					version: "1",
					needsCheckout: false,
					estimateCost: () => 1,
					...extra,
					run: async (input) => {
						ran.push(input.fixture.pull?.toString() ?? "?");
						return {
							findings: [{ title: "kept", path: "a.ts", line: 1 }],
							candidates: [],
							posted: [],
							usage: {},
							toolCalls: [],
							agentReviews: [],
							wallMs: 0,
						};
					},
				});
			};
			const go = async (args: string[], dir: string) => {
				const { lines, out } = collect();
				const code = await runReplay(
					["--live", "--strategy", "tool-loop", ...args],
					{
						fixturesDir: dir,
						out,
						client: fakeClient(),
						liveWiring: fetchOnly,
					},
				);
				return { code, text: lines.join("\n") };
			};

			it("stops at the first fixture with an unpriced round, saves its rounds and exits 1", async () => {
				const dir = tmp();
				const { id } = twoFixtures(dir);
				const ran: string[] = [];
				strategyWith({ actualCostUsd: () => undefined }, ran);
				const runFile = join(dir, "run.json");
				const { code, text } = await go(["--save-run", runFile], dir);
				expect(code).toBe(1);
				expect(ran).toHaveLength(1);
				expect(text).toContain("STOPPED: a round could not be priced");
				const saved = JSON.parse(readFileSync(runFile, "utf8"));
				expect(
					saved.rounds.map((r: { fixtureId: string }) => r.fixtureId),
				).toEqual([id]);
			});

			it("stops at the first fixture when the cap is reached, saves its rounds and exits 1", async () => {
				const dir = tmp();
				const { id } = twoFixtures(dir);
				const ran: string[] = [];
				strategyWith({ actualCostUsd: () => 5 }, ran);
				const runFile = join(dir, "run.json");
				const { code, text } = await go(
					["--max-cost", "5", "--save-run", runFile],
					dir,
				);
				expect(code).toBe(1);
				expect(ran).toHaveLength(1);
				expect(text).toContain("STOPPED: the cost cap was reached");
				const saved = JSON.parse(readFileSync(runFile, "utf8"));
				expect(
					saved.rounds.map((r: { fixtureId: string }) => r.fixtureId),
				).toEqual([id]);
			});

			it("still exits 0 when every round runs within the cap", async () => {
				const dir = tmp();
				twoFixtures(dir);
				const ran: string[] = [];
				strategyWith({ actualCostUsd: () => 1 }, ran);
				const { code, text } = await go(["--max-cost", "50"], dir);
				expect(code).toBe(0);
				expect(ran).toHaveLength(2);
				expect(text).not.toContain("STOPPED");
			});
		});

		describe("saved run completeness and spend", () => {
			const twoFixtures = (dir: string) => {
				const { id } = seedLive(dir, false);
				const second = makeFixture([["a"]], { pull: 2 });
				const secondId = fixtureId(second);
				writeFileSync(join(dir, `${secondId}.json`), JSON.stringify(second));
				writeFileSync(
					join(dir, `${secondId}.labels.json`),
					JSON.stringify({ ...makeLabels(), fixtureId: secondId }),
				);
				return { id, secondId };
			};
			const strategyWith = (
				extra: {
					actualCostUsd?: () => number | undefined;
					needsCheckout?: boolean;
				},
				ran: string[] = [],
			) => {
				resetStrategiesForTest();
				registerStrategy({
					name: "tool-loop",
					version: "1",
					needsCheckout: false,
					estimateCost: () => 1,
					...extra,
					run: async (input) => {
						ran.push(input.fixture.pull?.toString() ?? "?");
						return {
							findings: [{ title: "kept", path: "a.ts", line: 1 }],
							candidates: [],
							posted: [],
							usage: {},
							toolCalls: [],
							agentReviews: [],
							model: "m1",
							wallMs: 0,
						};
					},
				});
			};
			const go = async (
				args: string[],
				dir: string,
				wiring: Wiring = fetchOnly,
			) => {
				const { lines, out } = collect();
				const code = await runReplay(
					["--live", "--strategy", "tool-loop", ...args],
					{
						fixturesDir: dir,
						out,
						client: fakeClient(),
						liveWiring: wiring,
					},
				);
				return { code, text: lines.join("\n") };
			};
			const readRun = (path: string) => JSON.parse(readFileSync(path, "utf8"));

			it("marks a run that finished every fixture complete and records strategy, models and --as", async () => {
				const dir = tmp();
				twoFixtures(dir);
				strategyWith({ actualCostUsd: () => 1 });
				const runFile = join(dir, "run.json");
				const { code } = await go(
					["--max-cost", "50", "--save-run", runFile],
					dir,
				);
				expect(code).toBe(0);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(true);
				expect(saved.stopped).toBeUndefined();
				expect(saved.meta).toEqual({
					strategy: "tool-loop",
					model: ["m1"],
					as: null,
				});
				expect(saved.rounds[0].model).toBe("m1");
			});

			it("marks a run stopped by the cap incomplete and names the reason", async () => {
				const dir = tmp();
				twoFixtures(dir);
				strategyWith({ actualCostUsd: () => 5 });
				const runFile = join(dir, "run.json");
				await go(["--max-cost", "5", "--save-run", runFile], dir);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.stopped).toContain("the cost cap was reached");
			});

			it("marks a run stopped by an unpriced round incomplete", async () => {
				const dir = tmp();
				twoFixtures(dir);
				strategyWith({ actualCostUsd: () => undefined });
				const runFile = join(dir, "run.json");
				await go(["--save-run", runFile], dir);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.stopped).toBe("a round could not be priced");
			});

			it("marks a run that failed mid-way incomplete", async () => {
				const dir = tmp();
				twoFixtures(dir);
				resetStrategiesForTest();
				let calls = 0;
				registerStrategy({
					name: "tool-loop",
					version: "1",
					needsCheckout: false,
					estimateCost: () => 0,
					run: async () => {
						if (++calls > 1) throw new Error("boom");
						return {
							findings: [],
							candidates: [],
							posted: [],
							usage: {},
							toolCalls: [],
							agentReviews: [],
							wallMs: 0,
						};
					},
				});
				const runFile = join(dir, "run.json");
				await go(["--save-run", runFile], dir);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.stopped).toContain("live failed for");
			});

			it("marks a run with an unavailable checkout incomplete and carries the skipped round ids", async () => {
				const dir = tmp();
				const { id } = seedLive(dir, false);
				strategyWith({ needsCheckout: true });
				const runFile = join(dir, "run.json");
				const unavailable = (async () => ({
					unavailable: true,
					reason: "cannot fetch head",
				})) as never;
				const wiring = (() => ({
					fetchDiff: async () => ({ diff: "d", files: [], approximate: false }),
					withCheckout: unavailable,
				})) as unknown as Wiring;
				const { code } = await go(
					["--allow-checkout", "--save-run", runFile],
					dir,
					wiring,
				);
				expect(code).toBe(0);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.checkoutUnavailable).toEqual([
					{ fixtureId: id, round: 0 },
				]);
				expect(saved.stopped).toBe(
					`checkout unavailable for 1 round(s): ${id}#0`,
				);
			});

			it("does not advertise or leave a .partial file when the new run completes over an existing complete run", async () => {
				const dir = tmp();
				twoFixtures(dir);
				const runFile = join(dir, "run.json");
				strategyWith({ actualCostUsd: () => 1 });
				await go(["--max-cost", "50", "--save-run", runFile], dir);
				const { code, text } = await go(
					["--max-cost", "50", "--save-run", runFile],
					dir,
				);
				expect(code).toBe(0);
				expect(text).not.toContain(".partial");
				expect(existsSync(`${runFile}.partial`)).toBe(false);
				expect(readRun(runFile).complete).toBe(true);
			});

			it("records an unexpected error in the saved run, prints the spend and rethrows", async () => {
				const dir = tmp();
				twoFixtures(dir);
				strategyWith({ actualCostUsd: () => 1 });
				const runFile = join(dir, "run.json");
				const wiring = ((fixture: { pull?: number }) => ({
					fetchDiff: async () => {
						if (fixture.pull === 2) throw new Error("fetch exploded");
						return { diff: "d", files: [], approximate: false };
					},
				})) as unknown as Wiring;
				const { lines, out } = collect();
				await expect(
					runReplay(
						["--live", "--strategy", "tool-loop", "--save-run", runFile],
						{
							fixturesDir: dir,
							out,
							client: fakeClient(),
							liveWiring: wiring,
						},
					),
				).rejects.toThrow("fetch exploded");
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.stopped).toContain("fetch exploded");
				expect(lines.join("\n")).toMatch(/spent \$1\.00 of cap \$5\.00/);
			});

			it("does not read a saved run inside the fixtures directory as a fixture", async () => {
				const dir = tmp();
				twoFixtures(dir);
				const runFile = join(dir, "run.json");
				strategyWith({ actualCostUsd: () => 1 });
				await go(["--max-cost", "50", "--save-run", runFile], dir);
				const { code, text } = await go(
					["--max-cost", "50", "--save-run", runFile],
					dir,
				);
				expect(code).toBe(0);
				expect(text).not.toContain("undefined__");
				expect(readRun(runFile).complete).toBe(true);
			});

			it("fails a clean fixture whose checkout is unavailable and names the checkout, not the cost cap", async () => {
				const dir = tmp();
				seedLive(dir, true);
				strategyWith({ needsCheckout: true });
				const wiring = (() => ({
					fetchDiff: async () => ({ diff: "d", files: [], approximate: false }),
					withCheckout: (async () => ({
						unavailable: true,
						reason: "cannot fetch head",
					})) as never,
				})) as unknown as Wiring;
				const { code, text } = await go(["--allow-checkout"], dir, wiring);
				expect(code).toBe(1);
				expect(text).toContain("UNCHECKED");
				expect(text).toContain("checkout unavailable for round 0");
				expect(text).not.toContain("cost cap stopped");
			});

			it("never overwrites an existing complete run with an incomplete one and writes a .partial file", async () => {
				const dir = tmp();
				twoFixtures(dir);
				const runFile = join(dir, "run.json");
				strategyWith({ actualCostUsd: () => 1 });
				await go(["--max-cost", "50", "--save-run", runFile], dir);
				const complete = readFileSync(runFile, "utf8");
				strategyWith({ actualCostUsd: () => 5 });
				const { text } = await go(
					["--max-cost", "5", "--save-run", runFile],
					dir,
				);
				expect(readFileSync(runFile, "utf8")).toBe(complete);
				const partial = readRun(`${runFile}.partial`);
				expect(partial.complete).toBe(false);
				expect(text).toContain("keeps the earlier complete run");
			});

			it("marks a run incomplete when a fixture was skipped for a missing labels file", async () => {
				const dir = tmp();
				const { secondId } = twoFixtures(dir);
				rmSync(join(dir, `${secondId}.labels.json`));
				strategyWith({ actualCostUsd: () => 1 });
				const runFile = join(dir, "run.json");
				const { code } = await go(["--save-run", runFile], dir);
				expect(code).toBe(0);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.stopped).toBe(`${secondId} skipped: no labels file`);
			});

			it("marks a run incomplete when a clean fixture would post findings", async () => {
				const dir = tmp();
				seedLive(dir, true);
				resetStrategiesForTest();
				registerStrategy({
					name: "tool-loop",
					version: "1",
					needsCheckout: false,
					estimateCost: () => 0,
					run: async () => ({
						findings: [],
						candidates: [],
						posted: [
							{
								skill: "s.md",
								title: "t",
								path: "a.ts",
								line: 1,
								severity: "high",
							},
						],
						usage: {},
						toolCalls: [],
						agentReviews: [],
						wallMs: 0,
					}),
				});
				const runFile = join(dir, "run.json");
				const { code } = await go(["--save-run", runFile], dir);
				expect(code).toBe(1);
				const saved = readRun(runFile);
				expect(saved.complete).toBe(false);
				expect(saved.stopped).toContain("clean fixture would post findings");
			});

			it("prints the partial file message once at the end, not after every fixture", async () => {
				const dir = tmp();
				const { secondId } = twoFixtures(dir);
				const runFile = join(dir, "run.json");
				strategyWith({ actualCostUsd: () => 1 });
				await go(["--max-cost", "50", "--save-run", runFile], dir);
				rmSync(join(dir, `${secondId}.labels.json`));
				const { text } = await go(
					["--max-cost", "50", "--save-run", runFile],
					dir,
				);
				expect(text.split("keeps the earlier complete run")).toHaveLength(2);
			});

			it("writes the saved run with mode 0600 and leaves no temp file", async () => {
				const dir = tmp();
				seedLive(dir, false);
				strategyWith({ actualCostUsd: () => 1 });
				const runFile = join(dir, "run.json");
				await go(["--save-run", runFile], dir);
				expect(statSync(runFile).mode & 0o777).toBe(0o600);
				expect(readdirSync(dir).some((n) => n.endsWith(".tmp"))).toBe(false);
			});

			it("exits 2 before any paid call when the --save-run directory does not exist", async () => {
				const dir = tmp();
				seedLive(dir, false);
				const ran: string[] = [];
				strategyWith({ actualCostUsd: () => 1 }, ran);
				const { code, text } = await go(
					["--save-run", join(dir, "missing", "run.json")],
					dir,
				);
				expect(code).toBe(2);
				expect(ran).toEqual([]);
				expect(text).toContain("--save-run directory");
			});

			it("prints the spend against the cap, as an estimate when the strategy has no actual cost", async () => {
				const dir = tmp();
				seedLive(dir, false);
				strategyWith({});
				const { code, text } = await go(["--max-cost", "7"], dir);
				expect(code).toBe(0);
				expect(text).toContain("spent $1.00 of cap $7.00 (estimated)");
			});

			it("prints the actual spend without the estimate label when rounds are priced", async () => {
				const dir = tmp();
				seedLive(dir, false);
				strategyWith({ actualCostUsd: () => 2.5 });
				const { code, text } = await go(["--max-cost", "7"], dir);
				expect(code).toBe(0);
				expect(text).toContain("spent $2.50 of cap $7.00");
				expect(text).not.toContain("(estimated)");
				expect(text).not.toContain("WARNING");
			});

			it("warns and exits 1 when the last round overspends the cap", async () => {
				const dir = tmp();
				seedLive(dir, false);
				strategyWith({ actualCostUsd: () => 9 });
				const { code, text } = await go(["--max-cost", "5"], dir);
				expect(code).toBe(1);
				expect(text).toContain("spent $9.00 of cap $5.00");
				expect(text).toContain("WARNING: spend exceeded the cap");
			});

			it("does not warn when the spend equals the cap", async () => {
				const dir = tmp();
				seedLive(dir, false);
				strategyWith({ actualCostUsd: () => 5 });
				const { code, text } = await go(["--max-cost", "5"], dir);
				expect(code).toBe(0);
				expect(text).not.toContain("WARNING");
			});
		});

		it.each([
			["--seeds"],
			["--max-cost", "5"],
			["--allow-checkout"],
			["--save-run", "x.json"],
			["--rounds", "2"],
			["--experiment", "plan"],
			["--strategy", "a"],
			["--reviewer", "claude"],
			["--save-trace"],
			["--plan"],
			["--live"],
			["--record", "https://github.com/o/r/pull/1"],
			["--adjudicate", "f"],
			["--investigate-join", "f"],
			["--gate-plan", "0123456789abcdef"],
			["--as", "claude"],
		])("--gate rejects %s instead of ignoring it", async (...extra) => {
			const { lines, out } = collect();
			expect(
				await runReplay(["--gate", "a.json,b.json", ...extra], { out }),
			).toBe(2);
			expect(lines.join("\n")).toContain("--gate takes");
		});

		it("--gate rejects anything but two comma separated run files", async () => {
			const { out } = collect();
			expect(await runReplay(["--gate", "only-one.json"], { out })).toBe(2);
			expect(
				await runReplay(["--gate", "a.json,b.json", "--live"], { out }),
			).toBe(2);
		});
	});

	it("fails a clean fixture with no labels file", async () => {
		const dir = tmp();
		const { id } = seedLive(dir, true);
		rmSync(join(dir, `${id}.labels.json`));
		const { lines, out } = collect();
		expect(
			await runReplay(["--live"], {
				fixturesDir: dir,
				out,
				client: fakeClient(),
				liveWiring: wiringFor(0),
			}),
		).toBe(1);
		expect(lines).toContain(`FAIL ${id}: clean fixture has no labels file`);
	});

	it("re-record keeps heldOut and expect, drops traces, and notes it", async () => {
		const dir = tmp();
		const first = tmp();
		await runReplay([...recordArgs, "--fixtures", first], {
			client: fakeClient(),
			out: () => {},
		});
		const name = readdirSync(first).find(
			(n) => n.endsWith(".json") && !n.includes(".labels."),
		) as string;
		const f = JSON.parse(readFileSync(join(first, name), "utf8"));
		f.heldOut = true;
		f.expect = { clean: true };
		f.rounds = [
			{
				...(f.rounds[0] ?? {}),
				trace: { candidates: [], posted: [], usage: {} },
			},
		];
		writeFileSync(join(dir, name), JSON.stringify(f));
		const { lines, out } = collect();
		await runReplay([...recordArgs, "--fixtures", dir], {
			client: fakeClient(),
			out,
		});
		const after = JSON.parse(readFileSync(join(dir, name), "utf8"));
		expect(after.heldOut).toBe(true);
		expect(after.expect).toEqual({ clean: true });
		expect(JSON.stringify(after.rounds)).not.toContain("trace");
		expect(lines.join("\n")).toContain("replay --live --save-trace");
	});

	it("documents the new flags in usage and rejects --record with --save-trace", async () => {
		const { lines, out } = collect();
		expect(
			await runReplay([...recordArgs, "--live", "--save-trace"], {
				fixturesDir: tmp(),
				client: fakeClient(),
				out,
			}),
		).toBe(2);
		const text = lines.join("\n");
		for (const flag of [
			"--live",
			"--save-trace",
			"--held-out",
			"--expect-clean",
			"--strategy",
		])
			expect(text).toContain(flag);
	});

	it("--strategy a and the default both run strategy a", async () => {
		for (const args of [["--live", "--strategy", "a"], ["--live"]]) {
			const dir = tmp();
			seedLive(dir, false);
			const names: string[] = [];
			stubStrategy(
				0,
				() => 0,
				() => names.push("ran"),
			);
			expect(
				await runReplay(args, {
					fixturesDir: dir,
					out: () => {},
					client: fakeClient(),
					liveWiring: fetchOnly,
				}),
			).toBe(0);
			expect(names).toEqual(["ran"]);
		}
	});

	it("--strategy with an unknown name exits 2, lists known names and never builds the wiring", async () => {
		const dir = tmp();
		seedLive(dir, false);
		stubStrategy(0, () => 0);
		const wiring = vi.fn(fetchOnly as never) as unknown as Wiring;
		const { lines, out } = collect();
		expect(
			await runReplay(["--live", "--strategy", "nope"], {
				fixturesDir: dir,
				out,
				client: fakeClient(),
				liveWiring: wiring,
			}),
		).toBe(2);
		expect(wiring).not.toHaveBeenCalled();
		expect(lines.join("\n")).toContain('unknown strategy "nope"');
		expect(lines.join("\n")).toContain("registered: a");
	});

	it("--strategy needs a value", async () => {
		const { lines, out } = collect();
		expect(
			await runReplay(["--live", "--strategy"], {
				fixturesDir: tmp(),
				out,
				client: fakeClient(),
			}),
		).toBe(2);
		expect(lines.join("\n")).toContain("--strategy <name>");
	});

	it("--strategy requires --live and no --record", async () => {
		for (const args of [
			["--strategy", "a"],
			[...recordArgs, "--live", "--strategy", "a"],
		]) {
			const { lines, out } = collect();
			expect(
				await runReplay(args, {
					fixturesDir: tmp(),
					out,
					client: fakeClient(),
				}),
			).toBe(2);
			expect(lines.join("\n")).toContain(
				"--strategy requires --live without --record",
			);
		}
	});

	it.each([
		["--seeds", "--allow-checkout"],
		["--seeds", "--save-run", "x.json"],
		["--experiment", "plan", "--allow-checkout"],
		["--experiment", "plan", "--save-run", "x.json"],
		["--adjudicate-results", "--allow-checkout"],
		["--adjudicate-results", "--save-run", "x.json"],
	])("rejects --allow-checkout and --save-run in %s mode instead of ignoring them", async (...args) => {
		const { lines, out } = collect();
		expect(await runReplay(args, { fixturesDir: tmp(), out })).toBe(2);
		expect(lines.join("\n")).toMatch(/takes only/);
	});

	it("rejects flags used outside their mode", async () => {
		for (const args of [["--save-trace"], ["--held-out"], ["--expect-clean"]]) {
			const { lines, out } = collect();
			expect(await runReplay(args, { fixturesDir: tmp(), out })).toBe(2);
			expect(lines.join("\n")).toContain("require");
		}
	});
});

describe("defaultFixturesDir", () => {
	const root = join(import.meta.dirname, "..", "..");
	const want = join(root, "src", "replay", "fixtures");
	it("resolves to src/replay/fixtures from a src-style URL", () => {
		const url = pathToFileURL(join(root, "src", "replay", "command.ts")).href;
		expect(defaultFixturesDir(url)).toBe(want);
	});
	it("resolves to src/replay/fixtures from a dist-style URL", () => {
		const url = pathToFileURL(join(root, "dist", "replay", "command.js")).href;
		expect(defaultFixturesDir(url)).toBe(want);
	});
});

describe("runReplay --investigate-join", () => {
	const noRest: GhClient = {
		rest: () => Promise.reject(new Error("no network")),
		graphql: () => Promise.reject(new Error("no network")),
	};

	it("judges with the other family and prints the counts", async () => {
		const dir = tmp();
		const f = makeFixture([["a"]]);
		f.rounds[0] = {
			...f.rounds[0],
			trace: {
				candidates: [
					{
						skill: "s.md",
						title: "other wording",
						path: "a.ts",
						line: 1,
						severity: "P1",
					},
				],
				posted: [],
				usage: {},
			},
		} as (typeof f.rounds)[0];
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({
				...makeLabels({ labels: [makeLabel("a", "fixed")] }),
				fixtureId: id,
			}),
		);
		const families: string[] = [];
		const { lines, out } = collect();
		const code = await runReplay(
			["--investigate-join", id, "--fixtures", dir],
			{
				out,
				client: noRest,
				joinJudge: async (family) => {
					families.push(family);
					return async () => ({ verdict: "same", reason: "r" });
				},
			},
		);
		expect(code).toBe(0);
		expect(families).toEqual(["openai"]);
		expect(lines.join("\n")).toContain("judgeFoundMatcherMissed=1");
	});

	it("fetches each round's diff once and states the judgement is single-provider", async () => {
		const dir = tmp();
		const f = makeFixture([["a"]]);
		const cands = [1, 2, 3].map((n) => ({
			skill: "s.md",
			title: `other wording ${n}`,
			path: "a.ts",
			line: n * 100,
			severity: "P1",
		}));
		f.rounds[0] = {
			...f.rounds[0],
			trace: { candidates: cands, posted: [], usage: {} },
		} as (typeof f.rounds)[0];
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({
				...makeLabels({ labels: [makeLabel("a", "fixed")] }),
				fixtureId: id,
			}),
		);
		let calls = 0;
		const client: GhClient = {
			rest: () => {
				calls++;
				return Promise.reject(new Error("no network"));
			},
			graphql: () => Promise.reject(new Error("no network")),
		};
		const { lines, out } = collect();
		await runReplay(["--investigate-join", id, "--fixtures", dir], {
			out,
			client,
			joinJudge: async () => async () => ({
				verdict: "different",
				reason: "r",
			}),
		});
		expect(calls).toBe(1);
		const text = lines.join("\n");
		expect(text).toContain("judge: openai (");
		expect(text).toContain("single-provider judgement");
	});

	it("exits 2 when combined with other modes or given a path-like id", async () => {
		for (const args of [
			["--investigate-join", "x", "--live"],
			["--investigate-join", "x", "--save-trace"],
			["--investigate-join", "x", "--provider", "openai"],
			["--investigate-join", "x", "--bot", "some-bot"],
			["--investigate-join", "../x"],
			["--investigate-join"],
		])
			expect(await runReplay(args, { out: () => {} })).toBe(2);
	});

	it("--adjudicate-results registers the builtin strategies itself", async () => {
		resetStrategiesForTest();
		registerBuiltinStrategies();
		const real = samplePlan();
		const plan = {
			...real,
			strategies: real.strategies.map((s) => ({
				name: s.name,
				version: getStrategy(s.name).version,
			})),
		};
		resetStrategiesForTest();
		const dir = tmp();
		const planFile = join(dir, "plan.json");
		writeFileSync(planFile, JSON.stringify(plan));
		writeFileSync(join(dir, "plan.lock"), planHash(plan as never));
		const lines: string[] = [];
		await runReplay(
			[
				"--adjudicate-results",
				"--plan",
				"--plan-file",
				planFile,
				"--fixtures",
				dir,
			],
			{ out: (s) => lines.push(s), experimentsDir: dir },
		);
		expect(lines.join("\n")).not.toMatch(/unknown strategy/i);
		expect(lines.join("\n")).toContain("total distinct candidates");
	});

	it("exits 1 when the fixture is missing", async () => {
		expect(
			await runReplay(["--investigate-join", "nope", "--fixtures", tmp()], {
				out: () => {},
			}),
		).toBe(1);
	});
});

describe("runReplay --adjudicate", () => {
	const noRest: GhClient = {
		rest: () => Promise.reject(new Error("no network")),
		graphql: () => Promise.reject(new Error("no network")),
	};
	const withFiles: GhClient = {
		rest: async <T>() =>
			({ files: [{ filename: "a.ts", patch: "@@ -1 +1 @@\n+x" }] }) as T,
		graphql: () => Promise.reject(new Error("no network")),
	};

	function seedFixture(
		path: string | null = "a.ts",
		titles: string[] = ["unrelated cache invalidation race condition"],
		lines: number[] = [],
	) {
		const dir = tmp();
		const f = makeFixture([["a"]]);
		f.rounds[0] = {
			...f.rounds[0],
			trace: {
				candidates: titles.map((title, i) => ({
					skill: "s.md",
					title,
					path,
					line: lines[i] ?? i + 1,
					severity: "P1",
				})),
				posted: [],
				usage: {},
			},
		} as (typeof f.rounds)[0];
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({
				...makeLabels({ labels: [makeLabel("a", "fixed")] }),
				fixtureId: id,
			}),
		);
		return { dir, id };
	}

	const stubJudges = () => {
		const calls = { verdict: vi.fn(), audit: vi.fn() };
		const judges: AdjudicationJudges = {
			verdictJudges: async (producer, model, wantSecond) => {
				calls.verdict(producer, model, wantSecond);
				return {
					first: {
						family: "anthropic",
						model: "stub",
						run: async () => ({
							verdict: "real",
							scope: "change",
							reason: "r",
						}),
					},
					second: wantSecond
						? {
								family: "openai",
								model: "stub2",
								run: async () => ({
									verdict: "real",
									scope: "change",
									reason: "r",
								}),
							}
						: null,
				};
			},
			auditJudges: async () => {
				calls.audit();
				return {
					judge: { family: "anthropic", model: "stub", run: async () => [] },
					second: null,
				};
			},
		};
		return { judges, calls };
	};

	it("exits 2 on misuse", async () => {
		for (const args of [
			["--adjudicate", "x", "--plan", "--audit"],
			["--adjudicate", "../x"],
			["--adjudicate", "x", "--live"],
			["--adjudicate", "x", "--investigate-join", "y"],
			["--adjudicate", "x", "--record", "u"],
			["--plan"],
			["--audit"],
			["--max-openai", "2"],
			["--adjudicate", "x", "--max-openai", "-1"],
			["--adjudicate", "x", "--max-anthropic", "1.5"],
			["--adjudicate"],
		])
			expect(await runReplay(args, { out: () => {} })).toBe(2);
	});

	it("--adjudicate-results with --audit exits 2", async () => {
		for (const extra of [["--audit"], ["--adjudicate", "x"], ["--live"]])
			expect(
				await runReplay(["--adjudicate-results", ...extra], { out: () => {} }),
			).toBe(2);
	});

	it("--adjudicate-results dispatches with default caps", async () => {
		const dir = tmp();
		const planFile = join(dir, "plan.json");
		writeFileSync(planFile, JSON.stringify({ ...samplePlan(), draft: true }));
		const lines: string[] = [];
		const code = await runReplay(
			["--adjudicate-results", "--plan-file", planFile, "--fixtures", dir],
			{ out: (s) => lines.push(s), experimentsDir: dir },
		);
		expect(code).toBe(1);
		expect(lines.join("\n")).toContain("marked draft");
		expect(vi.mocked(runResultsAdjudication)).toHaveBeenLastCalledWith(
			expect.objectContaining({ caps: { anthropic: 40, openai: 0 } }),
		);
	});

	it("exits 1 when the fixture is missing", async () => {
		expect(
			await runReplay(["--adjudicate", "nope", "--fixtures", tmp()], {
				out: () => {},
			}),
		).toBe(1);
	});

	it("--plan constructs no judge and calls no model", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const constructed = vi.fn();
		const { lines, out } = collect();
		const code = await runReplay(
			["--adjudicate", id, "--plan", "--fixtures", dir],
			{
				out,
				client: noRest,
				adjudicationJudges: async () => {
					constructed();
					return judges;
				},
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(code).toBe(0);
		expect(constructed).not.toHaveBeenCalled();
		expect(calls.verdict).not.toHaveBeenCalled();
		expect(calls.audit).not.toHaveBeenCalled();
		const text = lines.join("\n");
		expect(text).toContain("candidates to judge: 1");
		expect(text).toContain("anthropic calls allowed: 1 of 40");
		expect(text).toContain("openai calls allowed: 0");
	});

	it.each([
		["a stale prompt hash", "old-hash", "claude-opus-5-5", 0],
		["a model the judges would not pick", PROMPT_HASH, "old-model", 0],
		["a current record", PROMPT_HASH, "claude-opus-5-5", 1],
	])("--plan counts a cached record with %s only if adjudicate would accept it", async (_n, hash, model, cached) => {
		const { dir, id } = seedFixture();
		const f = JSON.parse(
			readFileSync(join(dir, `${id}.json`), "utf8"),
		) as Parameters<typeof snapshotId>[0];
		new VerdictCache(join(dir, "cache")).put(
			snapshotId(f),
			claimKey({
				path: "a.ts",
				title: "unrelated cache invalidation race condition",
			}),
			{
				verdict: "not-real",
				scope: null,
				reason: "r",
				first: { family: "anthropic", model, promptHash: hash },
				second: null,
				secondVerdict: null,
				status: "single-family",
			},
		);
		const { lines, out } = collect();
		await runReplay(["--adjudicate", id, "--plan", "--fixtures", dir], {
			out,
			client: noRest,
			adjudicationDir: join(dir, "cache"),
		});
		const text = lines.join("\n");
		expect(text).toContain(`cached: ${cached}`);
		expect(text).toContain(`candidates to judge: ${1 - cached}`);
	});

	it("builds no judge for a fully cached run", async () => {
		const { dir, id } = seedFixture();
		const f = JSON.parse(
			readFileSync(join(dir, `${id}.json`), "utf8"),
		) as Parameters<typeof snapshotId>[0];
		new VerdictCache(join(dir, "cache")).put(
			snapshotId(f),
			claimKey({
				path: "a.ts",
				title: "unrelated cache invalidation race condition",
			}),
			{
				verdict: "not-real",
				scope: null,
				reason: "r",
				first: {
					family: "anthropic",
					model: "claude-opus-5-5",
					promptHash: PROMPT_HASH,
				},
				second: null,
				secondVerdict: null,
				status: "single-family",
			},
		);
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out,
			client: withFiles,
			adjudicationJudges: judges,
			adjudicationDir: join(dir, "cache"),
		});
		expect(calls.verdict).not.toHaveBeenCalled();
		expect(lines.join("\n")).toContain("cached=1");
	});

	it("builds no judge when the Anthropic cap defers everything", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		await runReplay(
			["--adjudicate", id, "--max-anthropic", "0", "--fixtures", dir],
			{
				out,
				client: withFiles,
				adjudicationJudges: judges,
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(calls.verdict).not.toHaveBeenCalled();
		expect(lines.join("\n")).toContain("deferred=1");
	});

	it("resolves the judge factory once and builds each producer-model group's judges once", async () => {
		const dir = tmp();
		const f = makeFixture([["a"], ["b"]]);
		const cand = (title: string, path: string) => ({
			skill: "s.md",
			title,
			path,
			line: 1,
			severity: "P1",
		});
		const [r0, r1] = f.rounds;
		if (!r0 || !r1) throw new Error("rounds");
		f.rounds[0] = {
			...r0,
			headSha: "h1",
			trace: {
				candidates: [
					cand("Alpha problem here", "a.ts"),
					cand("Bravo issue there", "a.ts"),
				],
				posted: [],
				usage: {},
			},
		} as typeof r0;
		f.rounds[1] = {
			...r1,
			headSha: "h2",
			trace: {
				candidates: [cand("Charlie bug elsewhere", "README.md")],
				posted: [],
				usage: {},
			},
		} as typeof r1;
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({
				...makeLabels({ labels: [makeLabel("a", "fixed")] }),
				fixtureId: id,
			}),
		);
		const client: GhClient = {
			rest: async <T>(route: string) =>
				({
					files: [
						{
							filename: route.endsWith("h1") ? "a.ts" : "README.md",
							patch: "@@ -1 +1 @@\n+x",
						},
					],
				}) as T,
			graphql: () => Promise.reject(new Error("no network")),
		};
		const { judges, calls } = stubJudges();
		const constructed = vi.fn();
		await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out: () => {},
			client,
			adjudicationJudges: async () => {
				constructed();
				return judges;
			},
			adjudicationDir: join(dir, "cache"),
		});
		expect(constructed).toHaveBeenCalledTimes(1);
		expect(calls.verdict.mock.calls.map((c) => c[1]).sort()).toEqual([
			"claude-haiku-5-5",
			"claude-sonnet-5-5",
		]);
	});

	it("defers a candidate whose line falls outside the shown part of a long patch", async () => {
		const { dir, id } = seedFixture(
			"a.ts",
			["Alpha problem here", "Bravo issue there"],
			[2, 900],
		);
		const long: GhClient = {
			rest: async <T>() =>
				({
					files: [
						{
							filename: "a.ts",
							patch: `@@ -0,0 +1,900 @@\n${Array.from({ length: 900 }, (_v, i) => `+const value${i + 1} = ${i + 1};`).join("\n")}`,
						},
					],
				}) as T,
			graphql: () => Promise.reject(new Error("no network")),
		};
		const seen: string[] = [];
		const { lines, out } = collect();
		await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out,
			client: long,
			adjudicationJudges: {
				verdictJudges: async () => ({
					first: {
						family: "anthropic",
						model: "stub",
						run: async (input) => {
							seen.push(input.claim.title);
							return { verdict: "not-real", scope: null, reason: "r" };
						},
					},
					second: null,
				}),
				auditJudges: async () => {
					throw new Error("unused");
				},
			},
			adjudicationDir: join(dir, "cache"),
		});
		expect(seen).toEqual(["Alpha problem here"]);
		const text = lines.join("\n");
		expect(text).toContain("line outside the shown patch");
		expect(text).toContain("deferred=1");
	});

	it("builds no audit judge for a cached audit", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const run = () =>
			runReplay(["--adjudicate", id, "--audit", "--fixtures", dir], {
				out: () => {},
				client: withFiles,
				adjudicationJudges: judges,
				adjudicationDir: join(dir, "cache"),
			});
		await run();
		await run();
		expect(calls.audit).toHaveBeenCalledTimes(1);
	});

	it("routes the producer model from the round's compare files and defaults the OpenAI cap to 0", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		const code = await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out,
			client: withFiles,
			adjudicationJudges: judges,
			adjudicationDir: join(dir, "cache"),
		});
		expect(code).toBe(0);
		expect(calls.verdict).toHaveBeenCalledWith(
			"anthropic",
			"claude-sonnet-5-5",
			false,
		);
		const text = lines.join("\n");
		expect(text).toContain("real=1");
		expect(text).toContain("single-family=1");
		expect(text).toContain("single-family verdicts have no second-model check");
		expect(text).toContain("anthropic=1 openai=0");
	});

	it("does not judge a candidate whose round diff could not be fetched", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		const code = await runReplay(
			["--adjudicate", id, "--max-openai", "3", "--fixtures", dir],
			{
				out,
				client: noRest,
				adjudicationJudges: judges,
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(code).toBe(0);
		expect(calls.verdict).not.toHaveBeenCalled();
		expect(existsSync(join(dir, "cache"))).toBe(false);
		const text = lines.join("\n");
		expect(text).toContain("evidence unavailable");
		expect(text).toContain("deferred=1");
	});

	it("aborts the audit without a record when the last round's diff cannot be fetched", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		const code = await runReplay(
			["--adjudicate", id, "--audit", "--fixtures", dir],
			{
				out,
				client: noRest,
				adjudicationJudges: judges,
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(code).toBe(1);
		expect(calls.audit).not.toHaveBeenCalled();
		expect(existsSync(join(dir, "cache"))).toBe(false);
		expect(lines.join("\n")).toContain("evidence unavailable");
	});

	it("judges a claim with the evidence of its first occurrence", async () => {
		const dir = tmp();
		const f = makeFixture([["a"], ["b"]]);
		const cand = (title: string, line: number) => ({
			skill: "s.md",
			title,
			path: "a.ts",
			line,
			severity: "P1",
		});
		const [r0, r1] = f.rounds;
		if (!r0 || !r1) throw new Error("rounds");
		f.rounds[0] = {
			...r0,
			headSha: "h1",
			trace: {
				candidates: [cand("Retry delay skipped", 1)],
				posted: [],
				usage: {},
			},
		} as typeof r0;
		f.rounds[1] = {
			...r1,
			headSha: "h2",
			trace: {
				candidates: [cand("skipped retry delay", 9)],
				posted: [],
				usage: {},
			},
		} as typeof r1;
		const id = fixtureId(f);
		writeFileSync(join(dir, `${id}.json`), JSON.stringify(f));
		writeFileSync(
			join(dir, `${id}.labels.json`),
			JSON.stringify({
				...makeLabels({ labels: [makeLabel("a", "fixed")] }),
				fixtureId: id,
			}),
		);
		const client: GhClient = {
			rest: async <T>(route: string) =>
				({
					files: [
						{
							filename: "a.ts",
							patch: route.endsWith("h1") ? "PATCH-ONE" : "PATCH-TWO",
						},
					],
				}) as T,
			graphql: () => Promise.reject(new Error("no network")),
		};
		const seen: string[] = [];
		const judges: AdjudicationJudges = {
			verdictJudges: async () => ({
				first: {
					family: "anthropic",
					model: "stub",
					run: async (input) => {
						seen.push(input.diffEvidence);
						return { verdict: "not-real", scope: null, reason: "r" };
					},
				},
				second: null,
			}),
			auditJudges: async () => {
				throw new Error("unused");
			},
		};
		await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out: () => {},
			client,
			adjudicationJudges: judges,
			adjudicationDir: join(dir, "cache"),
		});
		expect(seen).toHaveLength(1);
		expect(seen[0]).toContain("PATCH-ONE");
	});

	it.each([
		["a null path", null, withFiles, "unanchored finding, no evidence"],
		[
			"a file missing from the compare files",
			"z.ts",
			withFiles,
			"no patch evidence",
		],
		[
			"a file with no patch",
			"a.ts",
			{
				rest: async <T>() => ({ files: [{ filename: "a.ts" }] }) as T,
				graphql: () => Promise.reject(new Error("no network")),
			} satisfies GhClient,
			"no patch evidence",
		],
	])("defers a candidate with %s instead of judging it", async (_n, path, client, reason) => {
		const { dir, id } = seedFixture(path);
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		const code = await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out,
			client,
			adjudicationJudges: judges,
			adjudicationDir: join(dir, "cache"),
		});
		expect(code).toBe(0);
		expect(calls.verdict).not.toHaveBeenCalled();
		expect(existsSync(join(dir, "cache"))).toBe(false);
		const text = lines.join("\n");
		expect(text).toContain(reason);
		expect(text).toContain("deferred=1");
	});

	it("prints error samples next to the error count", async () => {
		const { dir, id } = seedFixture();
		const { lines, out } = collect();
		await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out,
			client: withFiles,
			adjudicationJudges: {
				verdictJudges: async () => ({
					first: {
						family: "anthropic",
						model: "stub",
						run: async () => {
							throw new Error("session expired");
						},
					},
					second: null,
				}),
				auditJudges: async () => {
					throw new Error("unused");
				},
			},
			adjudicationDir: join(dir, "cache"),
		});
		const text = lines.join("\n");
		expect(text).toContain("errors=1");
		expect(text).toContain("error samples: session expired");
	});

	it("--audit prints a failed cross-check", async () => {
		const { dir, id } = seedFixture();
		const { lines, out } = collect();
		const finding = {
			path: "a.ts",
			line: 1,
			title: "Unbounded loop never terminates on empty queue",
			body: "b",
		};
		await runReplay(
			["--adjudicate", id, "--audit", "--max-openai", "2", "--fixtures", dir],
			{
				out,
				client: withFiles,
				adjudicationJudges: {
					verdictJudges: async () => {
						throw new Error("unused");
					},
					auditJudges: async () => ({
						judge: {
							family: "anthropic",
							model: "stub",
							run: async () => [finding],
						},
						second: {
							family: "openai",
							model: "stub2",
							run: async () => {
								throw new Error("quota exhausted");
							},
						},
					}),
				},
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(lines.join("\n")).toContain("cross-check failed: quota exhausted");
	});

	it("aborts the audit without a record when the last round has no patch to audit", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		const empty: GhClient = {
			rest: async <T>() => ({ files: [] }) as T,
			graphql: () => Promise.reject(new Error("no network")),
		};
		const code = await runReplay(
			["--adjudicate", id, "--audit", "--fixtures", dir],
			{
				out,
				client: empty,
				adjudicationJudges: judges,
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(code).toBe(1);
		expect(calls.audit).not.toHaveBeenCalled();
		expect(existsSync(join(dir, "cache"))).toBe(false);
		expect(lines.join("\n")).toContain("evidence unavailable");
	});

	it("gives the judge line-numbered evidence", async () => {
		const { dir, id } = seedFixture();
		const seen: string[] = [];
		await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out: () => {},
			client: withFiles,
			adjudicationJudges: {
				verdictJudges: async () => ({
					first: {
						family: "anthropic",
						model: "stub",
						run: async (input) => {
							seen.push(input.diffEvidence);
							return { verdict: "not-real", scope: null, reason: "r" };
						},
					},
					second: null,
				}),
				auditJudges: async () => {
					throw new Error("unused");
				},
			},
			adjudicationDir: join(dir, "cache"),
		});
		expect(seen[0]).toContain("   1|+x");
	});

	it("stops at the first judge-construction failure instead of retrying per candidate", async () => {
		const { dir, id } = seedFixture("a.ts", [
			"Alpha problem here",
			"Bravo issue there",
			"Charlie bug elsewhere",
		]);
		const factory = vi.fn(async (): Promise<AdjudicationJudges> => {
			throw new Error("session expired");
		});
		const { lines, out } = collect();
		const code = await runReplay(["--adjudicate", id, "--fixtures", dir], {
			out,
			client: withFiles,
			adjudicationJudges: factory,
			adjudicationDir: join(dir, "cache"),
		});
		expect(code).toBe(1);
		expect(factory).toHaveBeenCalledTimes(1);
		const text = lines.join("\n");
		expect(text).toContain("judge unavailable: session expired");
		expect(text).toContain("errors=0");
		expect(text).not.toContain("error samples");
		expect(text).toContain("anthropic=0 openai=0");
		expect(existsSync(join(dir, "cache"))).toBe(false);
	});

	it("--audit runs the audit judges", async () => {
		const { dir, id } = seedFixture();
		const { judges, calls } = stubJudges();
		const { lines, out } = collect();
		const code = await runReplay(
			["--adjudicate", id, "--audit", "--fixtures", dir],
			{
				out,
				client: withFiles,
				adjudicationJudges: judges,
				adjudicationDir: join(dir, "cache"),
			},
		);
		expect(code).toBe(0);
		expect(calls.audit).toHaveBeenCalledTimes(1);
		expect(lines.join("\n")).toContain("audit:");
	});
});

describe("replay --experiment", () => {
	const lines = () => {
		const out: string[] = [];
		return { out, push: (s: string) => out.push(s) };
	};
	const misuse = [
		["--experiment", "plan", "--live"],
		["--experiment", "plan", "--strategy", "a"],
		["--experiment", "run", "--seeds"],
		["--experiment", "score", "--adjudicate", "x"],
		["--experiment", "plan", "--plan"],
		["--experiment", "plan", "--record", "https://github.com/o/r/pull/1"],
		["--experiment", "bogus"],
		["--experiment", "plan", "--final"],
		["--final"],
		["--plan-file", "x.json"],
	];

	it.each(misuse)("exits 2 for %s", async (...args) => {
		const l = lines();
		expect(await runReplay(args, { out: l.push })).toBe(2);
	});

	it("documents --experiment, --fixtures and score-only --final in the usage", async () => {
		const l = lines();
		await runReplay(["--final"], { out: l.push });
		const usage = l.out.join("\n");
		expect(usage).toMatch(
			/--experiment plan\|run\|score \[--plan-file <path>\] \[--fixtures <dir>\]/,
		);
		expect(usage).toMatch(/--final is for score only/);
	});

	it("exits 1 for a missing plan file without building any model", async () => {
		const l = lines();
		const code = await runReplay(
			[
				"--experiment",
				"plan",
				"--plan-file",
				join(tmpdir(), "no-such", "plan.json"),
			],
			{ out: l.push, fixturesDir: tmpdir() },
		);
		expect(code).toBe(1);
		expect(l.out.join("\n")).toMatch(/cannot load plan/);
	});
});
