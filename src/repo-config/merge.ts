import type { ValueSource } from "../config/env.js";
import type { Config } from "../config/schema.js";
import { compileGlob } from "../reviewer-tools/glob-match.js";
import { SKILL_NAMES } from "../skill-names.js";
import type { ReviewRules } from "./review-rules.js";
import type { RepoConfig } from "./schema.js";

type Tier = NonNullable<Config["reviewers"][string]["runOn"]>[number];
type MinSeverity = Config["review"]["minSeverity"];

export interface RepoOverrides {
	reviewerDisabled: boolean;
	runOn?: Tier[] | undefined;
	disabledSkills: ReadonlySet<string>;
	repoDisabledSkills: ReadonlySet<string>;
	extraSensitivePatterns: string[];
	minSeverity: MinSeverity;
	repoMinSeverity?: MinSeverity | undefined;
	ignoredKeys: string[];
	ignorePaths: string[];
	ignorePathsRejected?: number | undefined;
	customPrompt?: string | undefined;
	command?: string | undefined;
	reviewRules?: ReviewRules | undefined;
}

const SEVERITY_ORDER: readonly MinSeverity[] = ["P3", "P2", "P1"];

const repoMayOverride = (source: ValueSource | undefined): boolean =>
	source === "yaml" || source === "default";

export function mergeRepoConfig(args: {
	deployment: Config;
	sources: Record<string, ValueSource>;
	reviewerId: string;
	repo: RepoConfig | undefined;
}): RepoOverrides {
	const { deployment, sources, reviewerId, repo } = args;
	const reviewer = Object.hasOwn(deployment.reviewers, reviewerId)
		? deployment.reviewers[reviewerId]
		: undefined;
	const repoReviewer =
		repo?.reviewers && Object.hasOwn(repo.reviewers, reviewerId)
			? repo.reviewers[reviewerId]
			: undefined;

	let reviewerDisabled = !reviewer?.enabled;
	if (repoReviewer?.enabled === false) reviewerDisabled = true;

	let runOn: Tier[] | undefined = reviewer?.runOn;
	if (repoReviewer?.runOn) {
		const allowed = runOn;
		runOn = repoReviewer.runOn.filter((t) => !allowed || allowed.includes(t));
		if (runOn.length === 0) reviewerDisabled = true;
	}

	const repoDisabledSkills = new Set(
		Object.keys(repoReviewer?.skills ?? {}).filter((n) => SKILL_NAMES.has(n)),
	);
	const disabledSkills = new Set([
		...repoDisabledSkills,
		...deployment.review.disabledSkills.filter((n) => SKILL_NAMES.has(n)),
	]);

	const known = new Set(
		deployment.routing.sensitivePathPatterns.map((p) => p.toLowerCase()),
	);
	const extraSensitivePatterns: string[] = [];
	for (const pattern of repo?.routing?.sensitivePathPatterns ?? []) {
		const key = pattern.toLowerCase();
		if (known.has(key)) continue;
		known.add(key);
		extraSensitivePatterns.push(pattern);
	}

	if (disabledSkills.size >= SKILL_NAMES.size) reviewerDisabled = true;

	const repoFloor = repo?.review?.minSeverity;
	const repoMinSeverity =
		repoFloor &&
		SEVERITY_ORDER.indexOf(repoFloor) >
			SEVERITY_ORDER.indexOf(deployment.review.minSeverity)
			? repoFloor
			: undefined;
	const minSeverity = repoMinSeverity ?? deployment.review.minSeverity;

	const ignoredKeys: string[] = [];
	if (
		repo?.review?.customPrompt !== undefined &&
		!repoMayOverride(sources["review.customPrompt"])
	)
		ignoredKeys.push("review.customPrompt");
	if (
		repo?.review?.command !== undefined &&
		!repoMayOverride(sources["review.command"])
	)
		ignoredKeys.push("review.command");

	const ignorePaths = repo?.review?.ignorePaths ?? [];
	const ignorePathsRejected = ignoreMatcher(ignorePaths).rejected;

	return {
		reviewerDisabled,
		runOn,
		disabledSkills,
		repoDisabledSkills,
		extraSensitivePatterns,
		minSeverity,
		repoMinSeverity,
		ignoredKeys,
		ignorePaths,
		...(ignorePathsRejected > 0 && { ignorePathsRejected }),
		customPrompt:
			repoMayOverride(sources["review.customPrompt"]) &&
			repo?.review?.customPrompt?.trim()
				? repo.review.customPrompt
				: undefined,
		command: repoMayOverride(sources["review.command"])
			? repo?.review?.command
			: undefined,
	};
}

/** One fixed-text line for the review body when the repo disables skills or the
 * repo raises the severity floor above the deployment's. Built only from bare skill names in
 * SKILL_NAMES and the floor value. */
export function repoCoverageNotice(
	overrides: Pick<RepoOverrides, "repoDisabledSkills" | "repoMinSeverity">,
): string | null {
	const parts: string[] = [];
	if (overrides.repoDisabledSkills.size > 0) {
		const names = [...overrides.repoDisabledSkills].sort().join(", ");
		parts.push(`skills ${names} disabled`);
	}
	if (overrides.repoMinSeverity) {
		parts.push(`findings below ${overrides.repoMinSeverity} are hidden`);
	}
	return parts.length === 0
		? null
		: `Repository override active: ${parts.join("; ")}.`;
}

/** One fixed-text line naming repo settings that env or an alias pins. */
export function repoIgnoredNotice(keys: readonly string[]): string | null {
	if (keys.length === 0) return null;
	const many = keys.length > 1;
	return `Repository setting${many ? "s" : ""} ${keys.join(", ")} ignored: the deployment environment sets ${many ? "them" : "it"}.`;
}

/** One fixed-text line for the review body from the notes `fetchReviewRules` built. They name a path and a reason, never file content. */
export function repoRulesNotice(notes: readonly string[]): string | null {
	return notes.length === 0 ? null : `Repository rules: ${notes.join("; ")}.`;
}

const MAX_LIST_ALTERNATIVES = 1024;

/** The matcher for the repo's `review.ignorePaths` globs over repo-relative paths, compiled once. A trailing `/` means the whole directory. A glob that overflows, or that would push the list past 1024 brace-expanded alternatives in total, matches nothing and is counted in `rejected`. */
export function ignoreMatcher(patterns: readonly string[]): {
	matches: (path: string) => boolean;
	rejected: number;
} {
	let budget = MAX_LIST_ALTERNATIVES;
	let rejected = 0;
	const matchers: ((path: string) => boolean)[] = [];
	for (const pattern of patterns) {
		const compiled = compileGlob(
			pattern.endsWith("/") ? `${pattern}**` : pattern,
		);
		if ("overflow" in compiled || compiled.alternatives > budget) {
			rejected++;
			continue;
		}
		budget -= compiled.alternatives;
		matchers.push(compiled.matches);
	}
	return {
		matches: (path) => matchers.some((matches) => matches(path)),
		rejected,
	};
}

/** One fixed-text line for the review body with the count of files `review.ignorePaths` excluded. */
export function ignoredNotice(count: number): string | null {
	if (count <= 0) return null;
	return `Repository setting review.ignorePaths excluded ${count} ${count === 1 ? "file" : "files"} from this review.`;
}

/** One fixed-text line for the review body when `review.ignorePaths` globs were dropped as too complex. */
export function ignoreRejectedNotice(count: number): string | null {
	if (count <= 0) return null;
	return `${count} review.ignorePaths ${count === 1 ? "glob was" : "globs were"} too complex and ignored.`;
}
