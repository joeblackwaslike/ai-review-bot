import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
	type GateContext,
	type GateRun,
	gateVerdict,
	isCrossFile,
	labelFinding,
	pairRuns,
	runGate,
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
): GateRun => ({
	strategy: "x",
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

	it("fails with no evidence when either arm has no labeled cross-file findings", () => {
		const none = gateVerdict(score(0, 0), score(3, 0));
		expect(none.pass).toBe(false);
		expect(none.reasons.join(" ")).toContain("no evidence");
		expect(gateVerdict(score(3, 0), score(0, 0)).pass).toBe(false);
	});
});

describe("pairRuns", () => {
	it("keeps only the rounds both arms completed", () => {
		const mk = (rounds: [string, number][]): GateRun => ({
			strategy: "s",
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

describe("runGate", () => {
	it("scores two saved runs against fixtures and exits 1 on a failed gate", async () => {
		const dir = await mkdtemp(join(tmpdir(), "gate-"));
		try {
			const round = {
				index: 0,
				headSha: "h",
				claims: [
					claim("c1", "src/a.ts", 10, "missing null check on user lookup"),
				],
			};
			await writeFile(
				join(dir, "o__r__1__anthropic.json"),
				JSON.stringify({ owner: "o", repo: "r", rounds: [round] }),
			);
			await writeFile(
				join(dir, "o__r__1__anthropic.labels.json"),
				JSON.stringify({ labels: [{ claimId: "c1", label: "fixed" }] }),
			);
			const finding = {
				title: "missing null check on user lookup",
				path: "src/a.ts",
				line: 10,
				body: "see src/b.ts",
			};
			const save = async (
				name: string,
				findings: unknown[],
				strategy = name,
			) => {
				const path = join(dir, name);
				await writeFile(
					path,
					JSON.stringify({
						strategy,
						rounds: [{ fixtureId: "o__r__1__anthropic", round: 0, findings }],
					}),
				);
				return path;
			};
			const lines: string[] = [];
			const code = await runGate(
				await save("baseline", [finding], "a"),
				await save("tool-loop", [finding]),
				{
					fixturesDir: dir,
					listHeadTree: async () => ["src/a.ts", "src/b.ts"],
					out: (l) => lines.push(l),
				},
			);
			expect(code).toBe(1);
			expect(lines).toContain("gate FAIL");
			expect(lines.join("\n")).toContain("cross-file fixed 1, rejected 0");
			expect(lines.join("\n")).toContain("1 cross-file");
			expect(lines.join("\n")).toContain("lexical symbols only");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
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
	const twoRounds: GateRun = {
		strategy: "x",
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
		expect(scoreRun(twoRounds, both).fixed).toBe(1);
		expect(scoreRun(twoRounds, both).fixed).toBe(1);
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
			{
				strategy: "x",
				rounds: [{ fixtureId: "f", round: 0, findings: [finding] }],
			},
			() => twin,
		);
		expect(score).toMatchObject({ fixed: 1, rejected: 0 });
	});

	it("counts rounds and rounds whose tools were cut off", () => {
		const score = scoreRun(
			{
				strategy: "x",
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

describe("runGate inputs", () => {
	const setup = async (rounds: number) => {
		const dir = await mkdtemp(join(tmpdir(), "gate-"));
		const fixtureRounds = Array.from({ length: rounds }, (_, index) => ({
			index,
			headSha: `h${index}`,
			claims:
				index === 0
					? [claim("c1", "src/a.ts", 10, "missing null check on user lookup")]
					: [],
		}));
		await writeFile(
			join(dir, "f.json"),
			JSON.stringify({ owner: "o", repo: "r", rounds: fixtureRounds }),
		);
		await writeFile(
			join(dir, "f.labels.json"),
			JSON.stringify({ labels: [{ claimId: "c1", label: "fixed" }] }),
		);
		const save = async (
			name: string,
			strategy: string,
			ids: [string, number][],
		) => {
			const path = join(dir, name);
			await writeFile(
				path,
				JSON.stringify({
					strategy,
					rounds: ids.map(([fixtureId, round]) => ({
						fixtureId,
						round,
						findings: [],
					})),
				}),
			);
			return path;
		};
		return { dir, save };
	};

	it("lists only the head trees of rounds present in the paired runs", async () => {
		const { dir, save } = await setup(3);
		try {
			const asked: string[] = [];
			const a = await save("a.json", "a", [
				["f", 1],
				["f", 2],
			]);
			const b = await save("b.json", "tool-loop", [
				["f", 1],
				["f", 2],
			]);
			await runGate(a, b, {
				fixturesDir: dir,
				listHeadTree: async (_o, _r, sha) => {
					asked.push(sha);
					if (sha === "h0") throw new Error("unfetched");
					return [];
				},
				out: () => {},
			});
			expect(asked.sort()).toEqual(["h1", "h2"]);
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects runs labeled as the wrong strategies", async () => {
		const { dir, save } = await setup(1);
		try {
			const lines: string[] = [];
			const a = await save("a.json", "a-dm", [["f", 0]]);
			const b = await save("b.json", "tool-loop", [["f", 0]]);
			const code = await runGate(a, b, {
				fixturesDir: dir,
				listHeadTree: async () => [],
				out: (l) => lines.push(l),
			});
			expect(code).toBe(2);
			expect(lines.join("\n")).toContain("gate INVALID");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});

	it("rejects runs over different fixtures", async () => {
		const { dir, save } = await setup(1);
		try {
			const lines: string[] = [];
			const a = await save("a.json", "a", [["f", 0]]);
			const b = await save("b.json", "tool-loop", [
				["f", 0],
				["g", 0],
			]);
			expect(
				await runGate(a, b, {
					fixturesDir: dir,
					listHeadTree: async () => [],
					out: (l) => lines.push(l),
				}),
			).toBe(2);
			expect(lines.join("\n")).toContain("only one arm has g");
		} finally {
			await rm(dir, { recursive: true, force: true });
		}
	});
});
