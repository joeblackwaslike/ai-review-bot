export type FindingStatus = "open" | "resolved";

export interface PersistedFinding {
	id: string;
	path: string | null;
	line: number | null;
	title: string;
	severity: string;
	status: FindingStatus;
}

export interface ReviewState {
	lastReviewedSha: string;
	event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
	findings: PersistedFinding[];
	reviewedAt: string;
	reviewCount?: number | undefined;
	/** Skills that still owe this PR a whole-PR review (the agents marker's
	 * `pending` list). Absent or empty when the source review has no such
	 * marker: none pending. */
	incompleteSkills?: string[] | undefined;
}

/** A model title flattened to one plain line, so it cannot open a table row,
 * a bullet or a code span in text that later rounds parse. Finding ids are
 * computed over this form, so a title that was flattened for display still
 * matches the same finding arriving from the ledger. */
export function plainTitle(title: string): string {
	return title.replaceAll(/[`|]/g, "").replaceAll(/\s+/g, " ").trim();
}

export function findingId(
	path: string | null,
	line: number | null,
	title: string,
): string {
	return `${path ?? "-"}:${line ?? "-"}:${plainTitle(title).toLowerCase()}`;
}

const LOCATION_SUFFIX = /\s*\(`([^`]+):(\d+)`\)$/;

/** A path-less finding whose title ends in `` (`path:line`) ``, the form carried
 * and off-diff findings are listed in, gets that path and line and a clean title. */
export function recoverLocation<
	T extends { path: string | null; line: number | null; title: string },
>(f: T): T {
	if (f.path !== null) return f;
	const m = f.title.match(LOCATION_SUFFIX);
	if (!m) return f;
	return {
		...f,
		path: m[1],
		line: Number(m[2]),
		title: f.title.replace(LOCATION_SUFFIX, "").trim(),
	};
}

const SEVERITY_RANK: Record<string, number> = { P0: 4, P1: 3, P2: 2, P3: 1 };

/** The more severe of two severities; unknown values rank below P3. */
export const moreSevere = (a: string, b: string): string =>
	(SEVERITY_RANK[b] ?? 0) > (SEVERITY_RANK[a] ?? 0) ? b : a;

export function parseBodyFindings(body: string): PersistedFinding[] {
	const findings: PersistedFinding[] = [];
	// After Phase 1, 🔴 = P0 in new review bodies. Pre-Phase-1 reviews used 🔴 for
	// "high" (→P1), but upgrading those to P0 on re-parse is conservative and acceptable.
	const BADGE_TO_SEVERITY: Record<string, string> = {
		"🔴": "P0", // P0 (critical); pre-Phase-1 "high" findings are conservatively upgraded
		"🟠": "P1", // P1 badge (only emitted after Phase 1 lands)
		"🟡": "P2",
		"🟢": "P3",
	};
	for (const line of body.split("\n")) {
		// New 3-col format: | emoji | category | **title** |
		const row3 = line.match(
			/^\|\s*(🔴|🟠|🟡|🟢)\s*\|\s*[^|]+\s*\|\s*(.+?)\s*\|$/,
		);
		// Legacy 2-col format: | emoji | **title** |
		const row2 = line.match(/^\|\s*(🔴|🟠|🟡|🟢)\s*\|\s*(.+?)\s*\|$/);
		const row = row3 ?? row2;
		if (!row) continue;
		const [, badge, rowTitle] = row;
		if (badge === undefined || rowTitle === undefined) continue;
		const severity = BADGE_TO_SEVERITY[badge] ?? "P3";
		const title = rowTitle.replaceAll("**", "").trim();
		if (!title || title.toLowerCase() === "finding") continue;
		findings.push({
			id: findingId(null, null, title),
			path: null,
			line: null,
			title,
			severity,
			status: "open",
		});
	}
	return findings;
}
