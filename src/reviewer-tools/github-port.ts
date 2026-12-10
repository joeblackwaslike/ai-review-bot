export interface CheckRunSummary {
	id: number;
	name: string;
	status: string;
	conclusion: string | null;
	summary: string;
}

export type AnnotationLevel = "failure" | "warning" | "notice";

export interface Annotation {
	path: string;
	startLine: number;
	level: AnnotationLevel;
	message: string;
}

export type IssueKind = "closing_issue" | "referenced_issue" | "beads" | "spec";

export interface IssueSummary {
	kind: IssueKind;
	ref: string;
	title: string;
	body: string;
	labels: string[];
}

export interface CheckRunPage {
	runs: CheckRunSummary[];
	total: number;
}

export interface AnnotationPage {
	items: Annotation[];
	full: boolean;
}

export interface ClosingIssues {
	issues: IssueSummary[];
	truncated: boolean;
	omitted: number;
}

/** The GitHub reads the API-backed reviewer tools need, for one pull request. */
export interface GithubPort {
	checkRuns(ref: string): Promise<CheckRunPage>;
	annotations(checkRunId: number): Promise<AnnotationPage>;
	closingIssues(): Promise<ClosingIssues>;
	issue(ref: string): Promise<IssueSummary | undefined>;
}

interface RawLabel {
	name?: string;
}

interface RawIssue {
	number: number;
	title: string;
	body?: string | null;
	labels?: Array<string | RawLabel>;
	pull_request?: unknown;
}

export interface OctokitLike {
	rest: {
		checks: {
			listForRef(args: {
				owner: string;
				repo: string;
				ref: string;
				per_page: number;
			}): Promise<{
				data: {
					total_count: number;
					check_runs: Array<{
						id: number;
						name: string;
						status: string;
						conclusion: string | null;
						output?: { summary?: string | null };
					}>;
				};
			}>;
			listAnnotations(args: {
				owner: string;
				repo: string;
				check_run_id: number;
				per_page: number;
			}): Promise<{
				data: Array<{
					path: string;
					start_line: number;
					annotation_level?: string | null;
					message?: string | null;
				}>;
			}>;
		};
		issues: {
			get(args: {
				owner: string;
				repo: string;
				issue_number: number;
			}): Promise<{ data: RawIssue }>;
		};
	};
	graphql<T = unknown>(
		query: string,
		variables: Record<string, unknown>,
	): Promise<T>;
}

export interface PrTarget {
	owner: string;
	repo: string;
	prNumber: number;
}

interface ClosingIssuesResponse {
	repository: {
		pullRequest: {
			closingIssuesReferences: {
				pageInfo?: { hasNextPage?: boolean };
				nodes: Array<{
					number: number;
					title: string;
					body?: string | null;
					labels?: { nodes: RawLabel[] };
					repository?: { nameWithOwner?: string };
				}>;
			};
		};
	};
}

const CLOSING_ISSUES_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      closingIssuesReferences(first: 5) {
        pageInfo { hasNextPage }
        nodes { number title body labels(first: 10) { nodes { name } } repository { nameWithOwner } }
      }
    }
  }
}`;

const PAGE_SIZE = 100;
const ISSUE_REF = /^#?(\d{1,9})$/;

function annotationLevel(value: string | null | undefined): AnnotationLevel {
	return value === "failure" || value === "warning" ? value : "notice";
}

function labelNames(labels: Array<string | RawLabel> | undefined): string[] {
	return (labels ?? []).flatMap((l) => {
		const name = typeof l === "string" ? l : l.name;
		return name ? [name] : [];
	});
}

const DETAIL_CHARS = 200;

/** The HTTP status and message of a failed GitHub call, nothing else: request headers and tokens stay out. */
export function describePortError(err: unknown): string {
	const message = err instanceof Error ? err.message : String(err);
	const status = (err as { status?: unknown } | null)?.status;
	const prefix = typeof status === "number" ? `${status} ` : "";
	return `${prefix}${message}`.slice(0, DETAIL_CHARS);
}

export function octokitGithubPort(
	octokit: OctokitLike,
	target: PrTarget,
): GithubPort {
	const { owner, repo, prNumber } = target;
	return {
		async checkRuns(ref) {
			const { data } = await octokit.rest.checks.listForRef({
				owner,
				repo,
				ref,
				per_page: PAGE_SIZE,
			});
			return {
				total: data.total_count,
				runs: data.check_runs.map((r) => ({
					id: r.id,
					name: r.name,
					status: r.status,
					conclusion: r.conclusion,
					summary: r.output?.summary ?? "",
				})),
			};
		},
		async annotations(checkRunId) {
			const { data } = await octokit.rest.checks.listAnnotations({
				owner,
				repo,
				check_run_id: checkRunId,
				per_page: PAGE_SIZE,
			});
			return {
				full: data.length >= PAGE_SIZE,
				items: data.map((a) => ({
					path: a.path,
					startLine: a.start_line,
					level: annotationLevel(a.annotation_level),
					message: a.message ?? "",
				})),
			};
		},
		async closingIssues() {
			const data = await octokit.graphql<ClosingIssuesResponse>(
				CLOSING_ISSUES_QUERY,
				{ owner, repo, number: prNumber },
			);
			const refs = data.repository.pullRequest.closingIssuesReferences;
			const here = `${owner}/${repo}`.toLowerCase();
			const local = refs.nodes.filter(
				(n) => n.repository?.nameWithOwner?.toLowerCase() === here,
			);
			return {
				truncated: refs.pageInfo?.hasNextPage === true,
				omitted: refs.nodes.length - local.length,
				issues: local.map((n) => ({
					kind: "closing_issue" as const,
					ref: `#${n.number}`,
					title: n.title,
					body: n.body ?? "",
					labels: labelNames(n.labels?.nodes),
				})),
			};
		},
		async issue(ref) {
			const match = ISSUE_REF.exec(ref);
			if (match === null) return undefined;
			const { data } = await octokit.rest.issues.get({
				owner,
				repo,
				issue_number: Number(match[1]),
			});
			if (data.pull_request !== undefined) return undefined;
			return {
				kind: "referenced_issue",
				ref: `#${data.number}`,
				title: data.title,
				body: data.body ?? "",
				labels: labelNames(data.labels),
			};
		},
	};
}

/** The pull request's own text, which the author controls. */
export interface PrInfo {
	title: string;
	body: string;
	branch: string;
	headSha: string;
}
