import { describe, expect, it } from "vitest";
import type { ValueSource } from "../config/env.js";
import { ConfigSchema } from "../config/schema.js";
import { SKILL_NAMES } from "../skill-names.js";
import {
	ignoredNotice,
	ignoreMatcher,
	ignoreRejectedNotice,
	mergeRepoConfig,
	repoCoverageNotice,
	repoIgnoredNotice,
} from "./merge.js";
import type { RepoConfig } from "./schema.js";

const tier = { model: "anthropic/claude-sonnet-5-5", effort: "high" };
const tiers = { trivial: tier, normal: tier, complex: tier, deep: tier };

const deployment = (
	review: Record<string, unknown> = {},
	reviewer: Record<string, unknown> = {},
	routing: Record<string, unknown> = {},
) =>
	ConfigSchema.parse({
		version: 1,
		models: { "anthropic/claude-sonnet-5-5": {} },
		reviewers: { claude: { tiers, ...reviewer } },
		review,
		routing,
	});

const merge = (
	repo: RepoConfig | undefined,
	opts: {
		dep?: ReturnType<typeof deployment>;
		sources?: Record<string, ValueSource>;
		reviewerId?: string;
	} = {},
) =>
	mergeRepoConfig({
		deployment: opts.dep ?? deployment(),
		sources: opts.sources ?? {},
		reviewerId: opts.reviewerId ?? "claude",
		repo,
	});

describe("mergeRepoConfig", () => {
	it("unions deployment review.disabledSkills with the repo set and ignores unknown names", () => {
		const out = merge(
			{
				version: 1,
				reviewers: {
					claude: { skills: { "security-sast": { enabled: false } } },
				},
			},
			{ dep: deployment({ disabledSkills: ["comment-analyzer", "nonsense"] }) },
		);
		expect(out.disabledSkills).toEqual(
			new Set(["comment-analyzer", "security-sast"]),
		);
		expect(out.repoDisabledSkills).toEqual(new Set(["security-sast"]));
	});

	it("no repo file still disables the deployment skills, none as repo-sourced", () => {
		const out = merge(undefined, {
			dep: deployment({ disabledSkills: ["comment-analyzer"] }),
		});
		expect(out.disabledSkills).toEqual(new Set(["comment-analyzer"]));
		expect(out.repoDisabledSkills).toEqual(new Set());
	});

	it("no repo file yields the deployment values (nothing disabled, floor from deployment)", () => {
		const out = merge(undefined, { dep: deployment({ minSeverity: "P2" }) });
		expect(out).toEqual({
			reviewerDisabled: false,
			runOn: undefined,
			disabledSkills: new Set(),
			repoDisabledSkills: new Set(),
			extraSensitivePatterns: [],
			minSeverity: "P2",
			ignoredKeys: [],
			ignorePaths: [],
			customPrompt: undefined,
			command: undefined,
		});
	});

	it("repo disable turns the reviewer off even when the deployment enables it", () => {
		const out = merge({
			version: 1,
			reviewers: { claude: { enabled: false } },
		});
		expect(out.reviewerDisabled).toBe(true);
	});

	it("repo enabled true leaves the reviewer enabled", () => {
		const out = merge({
			version: 1,
			reviewers: { claude: { enabled: true } },
		});
		expect(out.reviewerDisabled).toBe(false);
	});

	it("repo cannot enable a deployment-disabled reviewer", () => {
		const out = merge(
			{ version: 1, reviewers: { claude: {} } },
			{ dep: deployment({}, { enabled: false }) },
		);
		expect(out.reviewerDisabled).toBe(true);
	});

	it("an unknown reviewer id yields reviewerDisabled true", () => {
		expect(merge(undefined, { reviewerId: "nope" }).reviewerDisabled).toBe(
			true,
		);
	});

	it("runOn is the intersection and an empty intersection disables the reviewer", () => {
		const dep = deployment({}, { runOn: ["normal", "complex"] });
		const some = merge(
			{ version: 1, reviewers: { claude: { runOn: ["complex", "deep"] } } },
			{ dep },
		);
		expect(some.runOn).toEqual(["complex"]);
		expect(some.reviewerDisabled).toBe(false);
		const none = merge(
			{ version: 1, reviewers: { claude: { runOn: ["trivial"] } } },
			{ dep },
		);
		expect(none.reviewerDisabled).toBe(true);
	});

	it("repo runOn alone restricts, and deployment runOn alone is kept", () => {
		expect(
			merge({ version: 1, reviewers: { claude: { runOn: ["deep"] } } }).runOn,
		).toEqual(["deep"]);
		expect(
			merge(undefined, { dep: deployment({}, { runOn: ["deep"] }) }).runOn,
		).toEqual(["deep"]);
	});

	it("minSeverity takes the stricter of deployment and repo", () => {
		const repo = (minSeverity: "P3" | "P2" | "P1"): RepoConfig => ({
			version: 1,
			review: { minSeverity },
		});
		const dep = deployment({ minSeverity: "P2" });
		expect(merge(repo("P1"), { dep }).minSeverity).toBe("P1");
		expect(merge(repo("P3"), { dep }).minSeverity).toBe("P2");
		expect(merge(repo("P1"), { dep }).repoMinSeverity).toBe("P1");
		expect(merge(repo("P3"), { dep }).repoMinSeverity).toBeUndefined();
		expect(merge(undefined, { dep }).repoMinSeverity).toBeUndefined();
	});

	it("sensitive patterns are appended and deduplicated", () => {
		const dep = deployment({}, {}, { sensitivePathPatterns: ["auth"] });
		const out = merge(
			{
				version: 1,
				routing: { sensitivePathPatterns: ["Auth", "billing", "BILLING"] },
			},
			{ dep },
		);
		expect(out.extraSensitivePatterns).toEqual(["billing"]);
	});

	it("collects disabled skills", () => {
		const out = merge({
			version: 1,
			reviewers: {
				claude: { skills: { "code-reviewer": { enabled: false } } },
			},
		});
		expect([...out.disabledSkills]).toEqual(["code-reviewer"]);
	});

	it("an inherited repo reviewer entry is ignored", () => {
		const reviewers = Object.create({ claude: { enabled: false } });
		const repo = { version: 1, reviewers } as unknown as RepoConfig;
		expect(merge(repo).reviewerDisabled).toBe(false);
	});

	it('a repo reviewer key like "__proto__" does not throw or disable anything', () => {
		const repo = JSON.parse(
			'{"version":1,"reviewers":{"__proto__":{"enabled":false}}}',
		) as RepoConfig;
		expect(merge(repo).reviewerDisabled).toBe(false);
	});

	it("a blank repo customPrompt never overrides the deployment prompt", () => {
		for (const customPrompt of ["", "  \n\t"]) {
			const repo: RepoConfig = { version: 1, review: { customPrompt } };
			expect(
				merge(repo, { sources: { "review.customPrompt": "yaml" } })
					.customPrompt,
			).toBeUndefined();
		}
	});

	it("an absent sources key with a repo customPrompt yields no override", () => {
		const repo: RepoConfig = { version: 1, review: { customPrompt: "hi" } };
		expect(merge(repo, { sources: {} }).customPrompt).toBeUndefined();
	});

	it("customPrompt from the repo applies only when the deployment value came from yaml or default", () => {
		const repo: RepoConfig = { version: 1, review: { customPrompt: "hi" } };
		expect(
			merge(repo, { sources: { "review.customPrompt": "default" } })
				.customPrompt,
		).toBe("hi");
		expect(
			merge(repo, { sources: { "review.customPrompt": "yaml" } }).customPrompt,
		).toBe("hi");
	});

	it("env-sourced customPrompt wins over the repo", () => {
		const repo: RepoConfig = { version: 1, review: { customPrompt: "hi" } };
		for (const source of ["env", "alias"] as const) {
			expect(
				merge(repo, { sources: { "review.customPrompt": source } })
					.customPrompt,
			).toBeUndefined();
		}
	});

	it("command follows the same rule", () => {
		const repo: RepoConfig = { version: 1, review: { command: "/x" } };
		expect(merge(repo, { sources: { "review.command": "yaml" } }).command).toBe(
			"/x",
		);
		expect(
			merge(repo, { sources: { "review.command": "env" } }).command,
		).toBeUndefined();
	});

	it("disabling every known skill disables the reviewer", () => {
		const skills = Object.fromEntries(
			[...SKILL_NAMES].map((n) => [n, { enabled: false as const }]),
		);
		const out = merge({ version: 1, reviewers: { claude: { skills } } });
		expect(out.reviewerDisabled).toBe(true);
	});

	it("disabling some skills leaves the reviewer on", () => {
		const out = merge({
			version: 1,
			reviewers: {
				claude: { skills: { "security-sast": { enabled: false } } },
			},
		});
		expect(out.reviewerDisabled).toBe(false);
	});

	it("reports a repo customPrompt and command that env or an alias pins", () => {
		const repo: RepoConfig = {
			version: 1,
			review: { customPrompt: "x", command: "/lgtm" },
		};
		const pinned = merge(repo, {
			sources: {
				"review.customPrompt": "alias",
				"review.command": "env",
			},
		});
		expect(pinned.customPrompt).toBeUndefined();
		expect(pinned.command).toBeUndefined();
		expect(pinned.ignoredKeys).toEqual([
			"review.customPrompt",
			"review.command",
		]);
		const free = merge(repo, {
			sources: { "review.customPrompt": "yaml", "review.command": "default" },
		});
		expect(free.ignoredKeys).toEqual([]);
		expect(
			merge(undefined, { sources: { "review.command": "env" } }).ignoredKeys,
		).toEqual([]);
	});
});

describe("repoCoverageNotice", () => {
	const none = {
		reviewerDisabled: false,
		disabledSkills: new Set<string>(),
		repoDisabledSkills: new Set<string>(),
		extraSensitivePatterns: [],
		minSeverity: "P3" as const,
		ignoredKeys: [] as string[],
	};
	it("is null when nothing reduces coverage", () => {
		expect(repoCoverageNotice(none)).toBeNull();
	});
	it("names skills and the floor from fixed strings", () => {
		expect(
			repoCoverageNotice({
				...none,
				repoDisabledSkills: new Set(["security-sast", "code-reviewer"]),
				repoMinSeverity: "P2",
			}),
		).toBe(
			"Repository override active: skills code-reviewer, security-sast disabled; findings below P2 are hidden.",
		);
	});
	it("names only the floor when no skill is disabled", () => {
		expect(
			repoCoverageNotice({
				...none,
				repoMinSeverity: "P1",
			}),
		).toBe("Repository override active: findings below P1 are hidden.");
	});
});

describe("repoIgnoredNotice", () => {
	it("is null with nothing ignored", () => {
		expect(repoIgnoredNotice([])).toBeNull();
	});
	it("names one key", () => {
		expect(repoIgnoredNotice(["review.command"])).toBe(
			"Repository setting review.command ignored: the deployment environment sets it.",
		);
	});
});

describe("ignorePaths", () => {
	it("carries the repo globs through the merge, empty when unset", () => {
		expect(merge(undefined).ignorePaths).toEqual([]);
		expect(
			merge({ version: 1, review: { ignorePaths: ["gen/**", "*.snap"] } })
				.ignorePaths,
		).toEqual(["gen/**", "*.snap"]);
	});

	it("matches paths against the globs", () => {
		const { matches } = ignoreMatcher(["gen/**", "*.snap"]);
		expect(matches("gen/a/b.ts")).toBe(true);
		expect(matches("src/deep/a.snap")).toBe(true);
		expect(matches("src/a.ts")).toBe(false);
		expect(ignoreMatcher([]).matches("src/a.ts")).toBe(false);
	});

	it("words the notice with the count and is null for none", () => {
		expect(ignoredNotice(0)).toBeNull();
		expect(ignoredNotice(1)).toBe(
			"Repository setting review.ignorePaths excluded 1 file from this review.",
		);
		expect(ignoredNotice(3)).toBe(
			"Repository setting review.ignorePaths excluded 3 files from this review.",
		);
	});

	it("pins the 1024 alternative budget across the list and reports the rest", () => {
		const heavy = (i: number) =>
			`{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}.h${i}`;
		const { matches, rejected } = ignoreMatcher([
			"gen/**",
			...Array.from({ length: 10 }, (_, i) => heavy(i)),
		]);
		expect(matches("gen/x.ts")).toBe(true);
		for (const i of [0, 1, 2]) expect(matches(`acegikmo.h${i}`)).toBe(true);
		expect(matches("acegikmo.h3")).toBe(false);
		expect(rejected).toBe(7);
	});

	it("rejects all but two of 50 copies of a 512-alternative glob", () => {
		const glob = "{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}*x*y*z*";
		const { rejected } = ignoreMatcher(Array.from({ length: 50 }, () => glob));
		expect(rejected).toBe(48);
	});

	it("anchors a slash glob at the root unless it starts with **/", () => {
		expect(ignoreMatcher(["vendor/"]).matches("a/vendor/x")).toBe(false);
		expect(ignoreMatcher(["**/vendor/"]).matches("a/vendor/x")).toBe(true);
		expect(ignoreMatcher(["**/vendor/"]).matches("vendor/x")).toBe(true);
	});

	it("treats a trailing slash as the whole directory", () => {
		const { matches } = ignoreMatcher(["docs/"]);
		expect(matches("docs/a.md")).toBe(true);
		expect(matches("docs/deep/a.md")).toBe(true);
		expect(matches("src/docs/a.md")).toBe(false);
	});

	it("counts rejected globs in the merged overrides", () => {
		const heavy = Array.from(
			{ length: 5 },
			(_, i) => `{a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}{o,p}{q,r}.h${i}`,
		);
		expect(
			merge({ version: 1, review: { ignorePaths: heavy } }).ignorePathsRejected,
		).toBe(3);
		expect(merge(undefined).ignorePathsRejected).toBeUndefined();
	});

	it("words the rejected-glob notice", () => {
		expect(ignoreRejectedNotice(0)).toBeNull();
		expect(ignoreRejectedNotice(1)).toBe(
			"1 review.ignorePaths glob was too complex and ignored.",
		);
		expect(ignoreRejectedNotice(3)).toBe(
			"3 review.ignorePaths globs were too complex and ignored.",
		);
	});
});
