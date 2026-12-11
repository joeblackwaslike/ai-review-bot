import { isOwnBotLogin } from "../review-metadata.js";
import type { PostDeps, PostEvent, StoredSubmission } from "./posting.js";

/** Pages read before a marker lookup gives up and throws. */
export const MAX_LOOKUP_PAGES = 100;
const PER_PAGE = 100;

/** The slice of Octokit the adapter uses. */
export interface ReviewsOctokit {
	request<T>(
		route: string,
		params: Record<string, unknown>,
	): Promise<{ data: T }>;
}

/** A marker lookup that could not prove the answer. The message carries no response content. */
export class ReviewLookupError extends Error {
	constructor(detail: string, options?: ErrorOptions) {
		super(`review lookup inconclusive: ${detail}`, options);
		this.name = "ReviewLookupError";
	}
}

interface ListedReview {
	id: number;
	body: string | null;
	commit_id?: string;
	user?: { login?: string | null } | null;
}

export interface PostDepsOptions {
	octokit: ReviewsOctokit;
	owner: string;
	repo: string;
	pullNumber: number;
	/** The reviewer app's slug; when set, only reviews its `[bot]` account posted match a marker. */
	appSlug?: string | undefined;
	scheduleRescan(runId: string, atMs: number): Promise<void> | void;
	clock?: () => number;
	emit?: (event: PostEvent) => void;
}

/** The real `PostDeps`: one POST per call, enforced by the caller's signal, and a
 * marker lookup that reads every page or throws. It deliberately does not reuse
 * `postReviewWithRetry`, whose own retries and marker would add POSTs inside the
 * state machine's attempt budget. */
export function createPostDeps(options: PostDepsOptions): PostDeps {
	const { octokit, owner, repo, pullNumber, appSlug } = options;
	return {
		async listReviewsWithMarker(headSha, marker) {
			const found: { id: number }[] = [];
			for (let page = 1; page <= MAX_LOOKUP_PAGES; page++) {
				const { data } = await octokit.request<ListedReview[]>(
					"GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
					{
						owner,
						repo,
						pull_number: pullNumber,
						per_page: PER_PAGE,
						page,
					},
				);
				if (!Array.isArray(data))
					throw new ReviewLookupError("page is not a list");
				for (const review of data)
					if (
						review.commit_id === headSha &&
						review.body?.includes(marker) &&
						isOwnBotLogin(review.user?.login, appSlug)
					)
						found.push({ id: review.id });
				if (data.length < PER_PAGE) return found;
			}
			throw new ReviewLookupError("page cap reached before the last page");
		},
		async createReview(submission: StoredSubmission, { signal }) {
			const { data } = await octokit.request<{ id: number }>(
				"POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
				{
					owner,
					repo,
					pull_number: pullNumber,
					commit_id: submission.headSha,
					event: submission.event,
					body: submission.body,
					comments: submission.comments,
					request: { signal, retries: 0 },
				},
			);
			return data;
		},
		clock: options.clock ?? Date.now,
		emit:
			options.emit ??
			((event) => {
				console.log("sandbox post event", event);
			}),
		scheduleRescan: options.scheduleRescan,
	};
}
