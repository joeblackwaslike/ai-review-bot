import {
	chmod,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type GateContext,
	type GateRound,
	type GateRun,
	gateVerdict,
	isCrossFile,
	labelFinding,
	MIN_PAIRED_ROUNDS,
	pairRuns,
	runGate,
	saveGateRun,
	saveRunProblem,
	scoreRun,
} from "./tool-loop-gate.js";
import type { PostedClaim } from "./types.js";

const TREE = new Set([
	"src/a.ts",
	"src/b.ts",
	"lib/util.ts",
	"README.md",
	"docs/guide.md",
]);

const claim = (id: string, path: string, line: number, title: string) =>
	({
		id,
		roundIndex: 0,
		reviewId: 0,
		source: "inline",
		commentId: null,
		path,
		line,
		severity: "high",
		title,
		text: title,
	}) satisfies PostedClaim;

describe("isCrossFile", () => {
	it("is true when the body names another head-tree file", () => {
		expect(
			isCrossFile(
				{
					title: "Mismatch",
					path: "src/a.ts",
					line: 3,
					body: "Callers in `src/b.ts` still pass the old shape.",
				},
				TREE,
			),
		).toBe(true);
	});

	it("is true when the title names the other file with a line suffix and trailing punctuation", () => {
		expect(
			isCrossFile(
				{ title: "Breaks lib/util.ts:42.", path: "src/a.ts", line: 3 },
				TREE,
			),
		).toBe(true);
	});

	it("is false when the only file named is the anchor path", () => {
		expect(
			isCrossFile(
				{
					title: "Null deref",
					path: "src/a.ts",
					line: 3,
					body: "See src/a.ts line 3.",
				},
				TREE,
			),
		).toBe(false);
	});

	it("is false when the named path does not exist in the head tree", () => {
		expect(
			isCrossFile(
				{ title: "Uses src/gone.ts", path: "src/a.ts", line: 3 },
				TREE,
			),
		).toBe(false);
	});

	it("ignores bare words that look like file names but are not tree paths", () => {
		expect(
			isCrossFile(
				{ title: "Node.js and e.g. foo.bar", path: "src/a.ts", line: 1 },
				TREE,
			),
		).toBe(false);
	});

	it("treats an unanchored finding that names a tree file as cross-file", () => {
		expect(
			isCrossFile({ title: "Update README.md", path: null, line: null }, TREE),
		).toBe(true);
	});
});

describe("labelFinding", () => {
	const claims = [
		claim("c1", "src/a.ts", 10, "missing null check on user lookup"),
		claim("c2", "src/a.ts", 50, "off by one in pagination loop"),
	];
	const labelOf = new Map([
		["c1", "fixed"],
		["c2", "rejected"],
	]);

	it("takes the label of the first labeled claim the finding restates", () => {
		expect(
			labelFinding(
				{
					title: "Missing null check on user lookup",
					path: "src/a.ts",
					line: 11,
				},
				claims,
				labelOf,
			),
		).toEqual({ claimId: "c1", label: "fixed" });
	});

	it("matches claims that are not in any repeat pair because it never reads repeat pairs", () => {
		expect(
			labelFinding(
				{
					title: "Off by one in pagination loop",
					path: "src/a.ts",
					line: 50,
				},
				claims,
				labelOf,
			),
		).toEqual({ claimId: "c2", label: "rejected" });
	});

	it("reports no outcome for a deferred label and for no match", () => {
		const deferred = new Map([["c1", "deferred"]]);
		expect(
			labelFinding(
				{
					title: "missing null check on user lookup",
					path: "src/a.ts",
					line: 10,
				},
				claims,
				deferred,
			),
		).toBeUndefined();
		expect(
			labelFinding(
				{ title: "unrelated", path: "src/z.ts", line: 1 },
				claims,
				labelOf,
			),
		).toBeUndefined();
	});
});

const ctx: GateContext = {
	claims: [
		claim("c1", "src/a.ts", 10, "missing null check on user lookup"),
		claim("c2", "src/a.ts", 50, "off by one in pagination loop"),
	],
	labelOf: new Map([
		["c1", "fixed"],
		["c2", "rejected"],
	]),
	headTree: TREE,
};

const run = (
	findings: { title: string; line: number; body?: string }[],
): { rounds: GateRound[] } => ({
	rounds: [
		{
			fixtureId: "f",
			round: 0,
			findings: findings.map((f) => ({ path: "src/a.ts", ...f })),
		},
	],
});

describe("scoreRun", () => {
	it("counts labeled findings overall and the cross-file subset separately", () => {
		const score = scoreRun(
			run([
				{
					title: "missing null check on user lookup",
					line: 10,
					body: "Also affects src/b.ts",
				},
				{ title: "off by one in pagination loop", line: 50 },
				{ title: "brand new thing", line: 99 },
			]),
			() => ctx,
		);
		expect(score).toMatchObject({
			findings: 3,
			fixed: 1,
			rejected: 1,
			newUnlabeled: 1,
			fixedXf: 1,
			rejectedXf: 0,
		});
	});

	it("skips rounds with no context", () => {
		expect(
			scoreRun(run([{ title: "x", line: 1 }]), () => undefined).findings,
		).toBe(0);
	});
});

describe("gateVerdict", () => {
	const score = (fixedXf: number, rejectedXf: number) => ({
		findings: 0,
		fixed: 0,
		rejected: 0,
		newUnlabeled: 0,
		duplicates: 0,
		crossFile: 0,
		newUnlabeledXf: 0,
		fixedXf,
		rejectedXf,
		toolsAbortedRounds: 0,
		rounds: 0,
	});

	it("passes when the tool loop fixes strictly more and its rejected share is no higher", () => {
		const v = gateVerdict(score(2, 2), score(3, 2));
		expect(v.pass).toBe(true);
	});

	it("fails when fixed cross-file findings are not strictly higher", () => {
		expect(gateVerdict(score(3, 1), score(3, 0)).pass).toBe(false);
	});

	it("fails when the rejected share is higher", () => {
		expect(gateVerdict(score(2, 1), score(4, 4)).pass).toBe(false);
	});

	it("passes when the rejected shares are equal because only a higher share fails", () => {
		const v = gateVerdict(score(1, 1), score(2, 2));
		expect(v.baselineRejectedShare).toBe(0.5);
		expect(v.toolLoopRejectedShare).toBe(0.5);
		expect(v.pass).toBe(true);
	});

	it("reports both reasons when fixed is not higher and the share is higher", () => {
		const v = gateVerdict(score(2, 0), score(1, 1));
		expect(v.pass).toBe(false);
		expect(v.reasons).toHaveLength(2);
		expect(v.reasons[0]).toContain(
			"cross-file fixed 1 is not above baseline 2",
		);
		expect(v.reasons[1]).toContain(
			"rejected share 0.500 is above baseline 0.000",
		);
	});

	it("fails with no evidence when either arm has no labeled cross-file findings", () => {
		const none = gateVerdict(score(0, 0), score(3, 0));
		expect(none.pass).toBe(false);
		expect(none.reasons.join(" ")).toContain("no evidence");
		expect(gateVerdict(score(3, 0), score(0, 0)).pass).toBe(false);
	});
});

describe("pairRuns", () => {
	it("keeps only the rounds both arms completed", () => {
		const mk = (rounds: [string, number][]) => ({
			rounds: rounds.map(([fixtureId, round]) => ({
				fixtureId,
				round,
				findings: [],
			})),
		});
		const [a, b] = pairRuns(
			mk([
				["f", 0],
				["f", 1],
				["g", 0],
			]),
			mk([
				["f", 1],
				["g", 0],
				["h", 0],
			]),
		);
		expect(a.rounds.map((r) => `${r.fixtureId}${r.round}`)).toEqual([
			"f1",
			"g0",
		]);
		expect(b.rounds.map((r) => `${r.fixtureId}${r.round}`)).toEqual([
			"f1",
			"g0",
		]);
	});
});

describe("isCrossFile on adversarial text", () => {
	const finding = (title: string, body = "") => ({
		title,
		body,
		path: "src/a.ts",
		line: 1,
	});

	it("counts a path inside a code fence because the text names it", () => {
		expect(
			isCrossFile(finding("x", "```\nimport b from 'src/b.ts'\n```"), TREE),
		).toBe(true);
	});

	it("normalizes a leading ./ and rejects ../ and URL forms that are not tree paths", () => {
		expect(isCrossFile(finding("see ./src/b.ts"), TREE)).toBe(true);
		expect(isCrossFile(finding("see ../src/b.ts"), TREE)).toBe(false);
		expect(
			isCrossFile(
				finding("see https://github.com/o/r/blob/main/src/b.ts"),
				TREE,
			),
		).toBe(false);
	});

	it("requires the file to exist in the head tree and to match case exactly", () => {
		expect(isCrossFile(finding("see src/removed-in-head.ts"), TREE)).toBe(
			false,
		);
		expect(isCrossFile(finding("see SRC/B.ts"), TREE)).toBe(false);
	});
});

describe("scoreRun credit", () => {
	const finding = {
		title: "missing null check on user lookup",
		path: "src/a.ts",
		line: 10,
	};
	const twoRounds: { rounds: GateRound[] } = {
		rounds: [
			{ fixtureId: "f", round: 0, findings: [finding, finding] },
			{ fixtureId: "f", round: 1, findings: [finding] },
		],
	};
	const both = () => ctx;

	it("credits a labeled claim once per arm across duplicates and rounds", () => {
		const score = scoreRun(twoRounds, both);
		expect(score).toMatchObject({ findings: 3, fixed: 1, duplicates: 2 });
	});

	it("credits the same claim again in a separate arm", () => {
		const otherArm = {
			rounds: [{ fixtureId: "f", round: 0, findings: [finding] }],
		};
		expect(scoreRun(twoRounds, both).fixed).toBe(1);
		expect(scoreRun(otherArm, both).fixed).toBe(1);
	});

	it("credits a finding that restates two claims to the first only", () => {
		const twin: GateContext = {
			...ctx,
			claims: [
				claim("c1", "src/a.ts", 10, "missing null check on user lookup"),
				claim("c9", "src/a.ts", 11, "missing null check on user lookup"),
			],
			labelOf: new Map([
				["c1", "fixed"],
				["c9", "rejected"],
			]),
		};
		const score = scoreRun(
			{ rounds: [{ fixtureId: "f", round: 0, findings: [finding] }] },
			() => twin,
		);
		expect(score).toMatchObject({ fixed: 1, rejected: 0 });
	});

	it("counts rounds and rounds whose tools were cut off", () => {
		const score = scoreRun(
			{
				rounds: [
					{ fixtureId: "f", round: 0, findings: [], toolsAborted: true },
					{ fixtureId: "f", round: 1, findings: [] },
				],
			},
			both,
		);
		expect(score).toMatchObject({ rounds: 2, toolsAbortedRounds: 1 });
	});
});

const XF_CLAIMS = [
	{
		id: "c1",
		line: 10,
		title: "missing null check on user lookup",
		label: "fixed",
	},
	{
		id: "c2",
		line: 200,
		title: "off by one in pagination loop",
		label: "fixed",
	},
	{
		id: "c3",
		line: 400,
		title: "race condition in cache invalidation handler",
		label: "rejected",
	},
	{
		id: "c4",
		line: 600,
		title: "unbounded retry loop swallows timeout errors",
		label: "rejected",
	},
];

const xfFinding = (n: number) => {
	const c = XF_CLAIMS[n - 1] as (typeof XF_CLAIMS)[number];
	return {
		title: c.title,
		path: "src/a.ts",
		line: c.line,
		body: "see src/b.ts",
	};
};

describe("runGate", () => {
	const ROUNDS = MIN_PAIRED_ROUNDS + 2;

	const setup = async (rounds = ROUNDS) => {
		const dir = await mkdtemp(join(tmpdir(), "gate-"));
		const fixtureRounds = Array.from({ length: rounds }, (_, index) => ({
			index,
			headSha: `h${index}`,
			claims:
				index === 0
					? XF_CLAIMS.map((c) => claim(c.id, "src/a.ts", c.line, c.title))
					: [],
		}));
		await writeFile(
			join(dir, "f.json"),
			JSON.stringify({ owner: "o", repo: "r", rounds: fixtureRounds }),
		);
		await writeFile(
			join(dir, "f.labels.json"),
			JSON.stringify({
				labels: XF_CLAIMS.map((c) => ({ claimId: c.id, label: c.label })),
			}),
		);
		const save = async (
			name: string,
			over: Partial<GateRun> & {
				findingsByRound?: Record<number, unknown[]>;
			} = {},
			ids: [string, number][] = fixtureRounds.map((r) => ["f", r.index]),
		) => {
			const { findingsByRound = {}, ...rest } = over;
			const path = join(dir, name);
			await writeFile(
				path,
				JSON.stringify({
					strategy: name === "a.json" ? "a" : "tool-loop",
					complete: true,
					meta: { strategy: "x", model: ["m"], as: null },
					checkoutUnavailable: [],
					...rest,
					rounds: ids.map(([fixtureId, round]) => ({
						fixtureId,
						round,
						model: "m",
						findings: findingsByRound[round] ?? [],
					})),
				}),
			);
			return path;
		};
		const gate = async (
			a: string,
			b: string,
			listHeadTree: (
				o: string,
				r: string,
				sha: string,
			) => Promise<string[]> = async () => ["src/a.ts", "src/b.ts"],
		) => {
			const lines: string[] = [];
			const code = await runGate(a, b, {
				fixturesDir: dir,
				listHeadTree,
				out: (l) => lines.push(l),
			});
			return { code, text: lines.join("\n"), lines };
		};
		return { dir, save, gate };
	};

	const withDir = async (
		rounds: number,
		body: (ctx: Awaited<ReturnType<typeof setup>>) => Promise<void>,
	) => {
		const ctx = await setup(rounds);
		try {
			await body(ctx);
		} finally {
			await rm(ctx.dir, { recursive: true, force: true });
		}
	};

	it("exits 1 and prints the counts when the tool arm does not fix more", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const same = { 0: [xfFinding(1)] };
			const { code, lines, text } = await gate(
				await save("a.json", { findingsByRound: same }),
				await save("t.json", { findingsByRound: same }),
			);
			expect(code).toBe(1);
			expect(lines).toContain("gate FAIL");
			expect(text).toContain("cross-file fixed 1, rejected 0");
			expect(text).toContain("1 cross-file");
			expect(text).toContain("lexical symbols only");
		});
	});

	it("exits 0 and prints gate PASS when the tool arm fixes more cross-file findings with a lower rejected share", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, lines } = await gate(
				await save("a.json", {
					findingsByRound: { 0: [xfFinding(1), xfFinding(3)] },
				}),
				await save("t.json", {
					findingsByRound: { 0: [xfFinding(1), xfFinding(2), xfFinding(3)] },
				}),
			);
			expect(code).toBe(0);
			expect(lines).toContain("gate PASS");
		});
	});

	it("exits 0 when the rejected shares are equal", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, lines } = await gate(
				await save("a.json", {
					findingsByRound: { 0: [xfFinding(1), xfFinding(3)] },
				}),
				await save("t.json", {
					findingsByRound: {
						0: [xfFinding(1), xfFinding(2), xfFinding(3), xfFinding(4)],
					},
				}),
			);
			expect(code).toBe(0);
			expect(lines).toContain("gate PASS");
		});
	});

	it("exits 1 and lists both reasons when fixed is not higher and the rejected share is higher", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, text } = await gate(
				await save("a.json", {
					findingsByRound: { 0: [xfFinding(1), xfFinding(2)] },
				}),
				await save("t.json", {
					findingsByRound: { 0: [xfFinding(1), xfFinding(3)] },
				}),
			);
			expect(code).toBe(1);
			expect(text).toContain("is not above baseline");
			expect(text).toContain("is above baseline");
		});
	});

	it("lists only the head trees of rounds present in the paired runs", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const asked: string[] = [];
			const ids = (from: number): [string, number][] =>
				Array.from({ length: ROUNDS - from }, (_, i) => ["f", i + from]);
			const a = await save("a.json", {}, ids(1));
			const b = await save("t.json", {}, ids(1));
			await gate(a, b, async (_o, _r, sha) => {
				asked.push(sha);
				if (sha === "h0") throw new Error("unfetched");
				return [];
			});
			expect(asked).not.toContain("h0");
			expect(asked).toHaveLength(ROUNDS - 1);
		});
	});

	it("exits 2 for runs labeled as the wrong strategies", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, text } = await gate(
				await save("a.json", { strategy: "a-dm" }),
				await save("t.json"),
			);
			expect(code).toBe(2);
			expect(text).toContain("gate INVALID");
		});
	});

	it("exits 2 for runs over different fixtures", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const base = Array.from({ length: ROUNDS }, (_, i): [string, number] => [
				"f",
				i,
			]);
			const { code, text } = await gate(
				await save("a.json", {}, base),
				await save("t.json", {}, [...base, ["g", 0]]),
			);
			expect(code).toBe(2);
			expect(text).toContain("only one arm has g");
		});
	});

	it("exits 2 when an arm is incomplete and names the reason", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, text } = await gate(
				await save("a.json"),
				await save("t.json", {
					complete: false,
					stopped: "the cost cap was reached at f",
				}),
			);
			expect(code).toBe(2);
			expect(text).toContain(
				"gate INVALID: tool-loop run is incomplete: the cost cap was reached at f",
			);
		});
	});

	it("exits 2 when the baseline arm is incomplete", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, text } = await gate(
				await save("a.json", {
					complete: false,
					stopped: "a round could not be priced",
				}),
				await save("t.json"),
			);
			expect(code).toBe(2);
			expect(text).toContain(
				"gate INVALID: a run is incomplete: a round could not be priced",
			);
		});
	});

	it("exits 2 when the arms ran as different reviewers", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const { code, text } = await gate(
				await save("a.json", {
					meta: { strategy: "a", model: ["m"], as: "claude" },
				}),
				await save("t.json", {
					meta: { strategy: "tool-loop", model: ["m"], as: "codex" },
				}),
			);
			expect(code).toBe(2);
			expect(text).toContain("different reviewers");
		});
	});

	it("exits 2 when a paired round used different models in the two arms", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const a = await save("a.json");
			const t = await save("t.json");
			const saved = JSON.parse(await readFile(t, "utf8"));
			saved.rounds[3].model = "other";
			await writeFile(t, JSON.stringify(saved));
			const { code, text } = await gate(a, t);
			expect(code).toBe(2);
			expect(text).toContain("different models at f#3");
		});
	});

	it("exits 2 when a paired round has no recorded model in either arm", async () => {
		await withDir(ROUNDS, async ({ save, gate }) => {
			const a = await save("a.json");
			const t = await save("t.json");
			for (const path of [a, t]) {
				const saved = JSON.parse(await readFile(path, "utf8"));
				saved.rounds[3].model = undefined;
				await writeFile(path, JSON.stringify(saved));
			}
			const { code, text } = await gate(a, t);
			expect(code).toBe(2);
			expect(text).toContain("model is unrecorded at f#3");
		});
	});

	it("exits 2 when an arm lists the same round twice", async () => {
		await withDir(MIN_PAIRED_ROUNDS, async ({ save, gate }) => {
			const ids: [string, number][] = Array.from(
				{ length: MIN_PAIRED_ROUNDS - 1 },
				(_, i) => ["f", i],
			);
			ids.push(["f", 0]);
			const { code, text } = await gate(
				await save("a.json", {}, ids),
				await save("t.json", {}, ids),
			);
			expect(code).toBe(2);
			expect(text).toContain("lists f#0 more than once");
		});
	});

	it("exits 2 with fewer than the minimum paired rounds", async () => {
		await withDir(MIN_PAIRED_ROUNDS - 1, async ({ save, gate }) => {
			const { code, text } = await gate(
				await save("a.json"),
				await save("t.json"),
			);
			expect(code).toBe(2);
			expect(text).toContain(
				`only ${MIN_PAIRED_ROUNDS - 1} paired rounds, at least ${MIN_PAIRED_ROUNDS} are needed`,
			);
		});
	});

	it("accepts exactly the minimum paired rounds", async () => {
		await withDir(MIN_PAIRED_ROUNDS, async ({ save, gate }) => {
			const { code } = await gate(await save("a.json"), await save("t.json"));
			expect(code).not.toBe(2);
		});
	});

	describe("unreadable input", () => {
		it("exits 2 for a missing run file", async () => {
			await withDir(ROUNDS, async ({ dir, save, gate }) => {
				const { code, text } = await gate(
					join(dir, "missing.json"),
					await save("t.json"),
				);
				expect(code).toBe(2);
				expect(text).toContain("gate INVALID: cannot read run file");
			});
		});

		it("exits 2 for malformed JSON", async () => {
			await withDir(ROUNDS, async ({ dir, save, gate }) => {
				const bad = join(dir, "a.json");
				await writeFile(bad, "{not json");
				const { code, text } = await gate(bad, await save("t.json"));
				expect(code).toBe(2);
				expect(text).toContain("is not valid JSON");
			});
		});

		it("exits 2 when rounds is missing", async () => {
			await withDir(ROUNDS, async ({ dir, save, gate }) => {
				const bad = join(dir, "a.json");
				await writeFile(
					bad,
					JSON.stringify({
						strategy: "a",
						complete: true,
						meta: { strategy: "a", model: [], as: null },
						checkoutUnavailable: [],
					}),
				);
				const { code, text } = await gate(bad, await save("t.json"));
				expect(code).toBe(2);
				expect(text).toContain("has the wrong shape: rounds");
			});
		});

		it("exits 2 when a round lacks fields the gate uses", async () => {
			await withDir(ROUNDS, async ({ save, gate }) => {
				const a = await save("a.json");
				const saved = JSON.parse(await readFile(a, "utf8"));
				delete saved.rounds[2].findings;
				await writeFile(a, JSON.stringify(saved));
				const { code, text } = await gate(a, await save("t.json"));
				expect(code).toBe(2);
				expect(text).toContain("has the wrong shape: rounds.2.findings");
			});
		});

		it("exits 2 for a fixture id that could leave the fixtures directory", async () => {
			await withDir(ROUNDS, async ({ save, gate }) => {
				const a = await save("a.json");
				const saved = JSON.parse(await readFile(a, "utf8"));
				saved.rounds[0].fixtureId = "../etc/passwd";
				await writeFile(a, JSON.stringify(saved));
				const { code, text } = await gate(a, await save("t.json"));
				expect(code).toBe(2);
				expect(text).toContain("rounds.0.fixtureId");
			});
		});

		it("exits 2 when a paired round is missing from its fixture file", async () => {
			await withDir(ROUNDS, async ({ save, gate }) => {
				const ids = Array.from(
					{ length: ROUNDS + 1 },
					(_, i): [string, number] => ["f", i],
				);
				const { code, text } = await gate(
					await save("a.json", {}, ids),
					await save("t.json", {}, ids),
				);
				expect(code).toBe(2);
				expect(text).toContain(
					`gate INVALID: fixture f has no round ${ROUNDS}`,
				);
			});
		});

		it("exits 2 when the labels file is missing", async () => {
			await withDir(ROUNDS, async ({ dir, save, gate }) => {
				await rm(join(dir, "f.labels.json"));
				const { code, text } = await gate(
					await save("a.json"),
					await save("t.json"),
				);
				expect(code).toBe(2);
				expect(text).toContain("gate INVALID: cannot read labels file");
			});
		});

		it("exits 2 when the fixture file is missing", async () => {
			await withDir(ROUNDS, async ({ dir, save, gate }) => {
				await rm(join(dir, "f.json"));
				const { code, text } = await gate(
					await save("a.json"),
					await save("t.json"),
				);
				expect(code).toBe(2);
				expect(text).toContain("gate INVALID: cannot read fixture");
			});
		});

		it("exits 2 when listing the head tree throws", async () => {
			await withDir(ROUNDS, async ({ save, gate }) => {
				const { code, text } = await gate(
					await save("a.json"),
					await save("t.json"),
					async () => {
						throw new Error("could not list o/r at h1: no clone");
					},
				);
				expect(code).toBe(2);
				expect(text).toContain(
					"gate INVALID: could not list o/r at h1: no clone",
				);
			});
		});
	});
});

describe("saving a run", () => {
	const run = (complete: boolean, stopped?: string): GateRun => ({
		strategy: "a",
		complete,
		stopped,
		meta: { strategy: "a", model: ["m"], as: null },
		checkoutUnavailable: [],
		rounds: [],
	});

	const inTmp = async (body: (dir: string) => Promise<void>) => {
		const dir = await mkdtemp(join(tmpdir(), "saverun-"));
		try {
			await body(dir);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	};

	it("writes a complete run to the path", async () => {
		await inTmp(async (dir) => {
			const path = join(dir, "run.json");
			expect(await saveGateRun(path, run(true))).toBe(path);
			expect(JSON.parse(await readFile(path, "utf8")).complete).toBe(true);
		});
	});

	it("does not replace a complete file with an incomplete run and writes a .partial file instead", async () => {
		await inTmp(async (dir) => {
			const path = join(dir, "run.json");
			await saveGateRun(path, run(true));
			const written = await saveGateRun(
				path,
				run(false, "the cost cap was reached"),
			);
			expect(written).toBe(`${path}.partial`);
			expect(JSON.parse(await readFile(path, "utf8")).complete).toBe(true);
			expect(JSON.parse(await readFile(written, "utf8")).stopped).toBe(
				"the cost cap was reached",
			);
		});
	});

	it("replaces an incomplete file and an unreadable file with an incomplete run", async () => {
		await inTmp(async (dir) => {
			const path = join(dir, "run.json");
			await writeFile(path, "{broken");
			expect(await saveGateRun(path, run(false, "x"))).toBe(path);
			expect(await saveGateRun(path, run(false, "y"))).toBe(path);
			expect(JSON.parse(await readFile(path, "utf8")).stopped).toBe("y");
		});
	});

	it("lets a complete run replace a complete file", async () => {
		await inTmp(async (dir) => {
			const path = join(dir, "run.json");
			await saveGateRun(path, run(true));
			expect(await saveGateRun(path, { ...run(true), strategy: "b" })).toBe(
				path,
			);
			expect(JSON.parse(await readFile(path, "utf8")).strategy).toBe("b");
		});
	});

	it("writes the file with mode 0600 through a uniquely named temp file that is gone afterwards", async () => {
		await inTmp(async (dir) => {
			const path = join(dir, "run.json");
			await saveGateRun(path, run(true));
			expect((await stat(path)).mode & 0o777).toBe(0o600);
			expect(await readdir(dir)).toEqual(["run.json"]);
		});
	});

	describe("saveRunProblem", () => {
		it("is undefined for a writable existing directory", async () => {
			await inTmp(async (dir) => {
				expect(await saveRunProblem(join(dir, "run.json"))).toBeUndefined();
			});
		});

		it("names a directory that does not exist", async () => {
			await inTmp(async (dir) => {
				expect(await saveRunProblem(join(dir, "nope", "run.json"))).toContain(
					"is not writable",
				);
			});
		});

		it("names a directory that is not writable", async () => {
			await inTmp(async (dir) => {
				const locked = join(dir, "locked");
				await mkdir(locked);
				await chmod(locked, 0o500);
				try {
					expect(await saveRunProblem(join(locked, "run.json"))).toContain(
						"is not writable",
					);
				} finally {
					await chmod(locked, 0o700);
				}
			});
		});

		it("names a parent that is a file", async () => {
			await inTmp(async (dir) => {
				const file = join(dir, "file");
				await writeFile(file, "x");
				expect(await saveRunProblem(join(file, "run.json"))).toContain(
					"--save-run directory",
				);
			});
		});
	});
});
