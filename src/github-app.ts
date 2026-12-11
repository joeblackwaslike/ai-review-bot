import { randomUUID } from "node:crypto";
import { App, type Octokit } from "octokit";
import type { ResolvedAuth } from "./auth.js";
import { createCheckRun } from "./check-run.js";
import { isTrustedAuthorAssociation, parseReviewCommand } from "./commands.js";
import { getConfigTree, getLoadedConfig } from "./config/load.js";
import type { AppConfig } from "./config.js";
import type { KvClient } from "./feedback/kv.js";
import { createUpstashKv } from "./feedback/kv.js";
import { persistPostedComments } from "./feedback/persist.js";
import { recordPostedComment } from "./feedback/store.js";
import { capturePostedReview, persistDiscards } from "./improve/capture.js";
import { getDb } from "./improve/db/client.js";
import { fenceFor, neutralizeModelText } from "./model-text.js";
import {
	billingUrl,
	providerLabel,
	quotaCommentMarker,
	rateLimitCommentMarker,
} from "./notify.js";
import { primePrices } from "./pricing.js";
import {
	type DefaultBranchHead,
	fetchRepoConfig,
	type RepoConfigOctokit,
	resolveDefaultBranchHead,
} from "./repo-config/fetch.js";
import { mergeRepoConfig, type RepoOverrides } from "./repo-config/merge.js";
import {
	fetchReviewRules,
	type ReviewRules,
} from "./repo-config/review-rules.js";
import { resolveStaleThreads } from "./resolve-threads.js";
import type { ReviewContext, ReviewDecision } from "./review.js";
import { buildReview } from "./review.js";
import {
	acquireReviewClaim,
	releaseReviewClaim,
	reviewClaimKey,
} from "./review-claim.js";
import { ReviewTimeBudgetError } from "./review-deadline.js";
import { isOwnBotLogin } from "./review-metadata.js";
import { legacyProviderOf, type ReviewerId } from "./reviewer-id.js";
import {
	getLiveReviewerAppConfig,
	getReviewerAppConfig,
	ReviewerNotReadyError,
	reviewerReadiness,
} from "./reviewers.js";
import { sandboxEnabled } from "./sandbox/enabled.js";
import { newRunId } from "./sandbox/run-id.js";
import type { SandboxReviewDeps } from "./sandbox/run-sandbox-review.js";
import type { ReviewRunMessage } from "./scheduler.js";
import { scheduleReview } from "./scheduler.js";

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

export function selectReviewDelayMs(action: string, config: AppConfig): number {
	return action === "synchronize"
		? config.reviewResyncDelayMs
		: config.reviewDelayMs;
}

/** TTL for the per-commit review idempotency claim. Comfortably longer than a
 * full review run (which is bounded by the function's maxDuration) so the lock
 * outlives the agents; it auto-expires as a backstop if a crash skips the
 * explicit release. */
export const REVIEW_CLAIM_TTL_SECONDS = 1200;

/** `checked: false` means the lookup itself could not complete (a GET
 * failure, a malformed response, or the page cap below) — the caller must
 * treat this as "unknown", never as "confirmed absent". Only `checked: true`
 * with `reviewId: null` means every review on the PR was actually inspected
 * and none carried the marker. */
type ReviewLookupResult =
	| { checked: true; reviewId: number | null }
	| { checked: false };

// A page cap, not a real limit — this only fires on a pathologically
// churned PR (5000+ reviews) and exists so a genuinely runaway loop can't
// spin forever; hitting it degrades to "unknown" (see ReviewLookupResult),
// the same as any other lookup failure.
const MAX_REVIEW_LOOKUP_PAGES = 50;

/** Searches every review on the PR for one carrying this exact marker — an
 * opaque, cryptographically random token generated once per logical
 * submission attempt (see `postReviewWithRetry`), embedded as an invisible
 * HTML comment at the top of the body actually sent to GitHub. Matching on
 * the marker rather than the whole body is deliberate, not incidental:
 *
 *   - It is immune to GitHub normalising whitespace/line-endings on the
 *     round-trip (a real risk with whole-body string equality — if GitHub
 *     ever trims/reformats, an exact-body check would silently NEVER match
 *     and reproduce the original bug while looking fixed).
 *   - It cannot coincidentally match an unrelated review that happens to
 *     share the same commit + generic body text (e.g. two separate
 *     zero-finding "COMMENT" reviews) — a UUID has no collision risk, so a
 *     match unambiguously means "this exact submission attempt landed",
 *     with no need to also compare inline comments to rule out a false
 *     positive.
 *
 * Same invisible-marker technique this codebase already uses for
 * quota/rate-limit dedup (see `quotaCommentMarker`/`rateLimitCommentMarker`
 * in notify.ts). Paginates fully rather than checking only the first page:
 * on a busy PR (many prior review rounds — exactly the kind most likely to
 * trigger the secondary rate limit this check exists to survive) the
 * matching review can land beyond an early page, and a partial check would
 * wrongly report "not found" and retry into a real duplicate. */
async function findMatchingReview(
	octokit: Awaited<ReturnType<App["getInstallationOctokit"]>>,
	params: { owner: string; repo: string; pullNumber: number },
	marker: string,
): Promise<ReviewLookupResult> {
	try {
		for (let page = 1; page <= MAX_REVIEW_LOOKUP_PAGES; page++) {
			const response = await octokit.request(
				"GET /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
				{
					owner: params.owner,
					repo: params.repo,
					pull_number: params.pullNumber,
					per_page: 100,
					page,
				},
			);
			const reviews = response.data as
				| Array<{ id: number; body: string | null }>
				| undefined;
			if (!Array.isArray(reviews)) return { checked: false };
			const match = reviews.find((r) => r.body?.includes(marker));
			if (match) return { checked: true, reviewId: match.id };
			if (reviews.length < 100) return { checked: true, reviewId: null };
		}
		return { checked: false };
	} catch (error) {
		// A bare swallow here would hide a genuine regression in this path
		// behind an innocuous-looking "couldn't verify, refusing to retry"
		// — log it so that distinction is visible in production.
		console.error("findMatchingReview lookup failed", error);
		return { checked: false };
	}
}

async function postReviewWithRetry(
	octokit: Awaited<ReturnType<App["getInstallationOctokit"]>>,
	params: {
		owner: string;
		repo: string;
		pullNumber: number;
		commitId: string;
		event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE";
		body: string;
		comments: ReviewDecision["comments"];
	},
	maxAttempts = 3,
): Promise<number> {
	const delays = [3000, 6000];
	let lastError: unknown;

	// One marker per logical submission attempt, reused across every retry
	// of it — never regenerated mid-loop, or a retry's own lookup would
	// never find an earlier retry's marker. Prepended as an invisible HTML
	// comment; the caller's `params.body` (used elsewhere for the fallback
	// comment, PR summary, etc.) is never mutated.
	const postMarker = `<!-- ai-review:post-attempt:${randomUUID()} -->`;
	const wireBody = `${postMarker}\n${params.body}`;

	for (let attempt = 0; attempt < maxAttempts; attempt++) {
		try {
			const response = await octokit.request(
				"POST /repos/{owner}/{repo}/pulls/{pull_number}/reviews",
				{
					owner: params.owner,
					repo: params.repo,
					pull_number: params.pullNumber,
					commit_id: params.commitId,
					event: params.event,
					body: wireBody,
					comments: params.comments,
				},
			);
			// GitHub returns the created review's id here. An unexpected shape would yield
			// undefined, which downstream persist matches against pull_request_review_id —
			// no comments match, so persistence is a safe no-op rather than mis-attributing.
			return (response.data as { id: number }).id;
		} catch (error) {
			lastError = error;
			console.error(
				`review POST attempt ${attempt + 1}/${maxAttempts} failed`,
				error,
			);

			// GitHub can process the write and still hand the client an error —
			// a secondary rate limit response, a dropped connection after
			// commit, a timeout past the point the review was actually
			// created. A blind retry then POSTs a second, fully duplicate
			// review. Confirmed live: ai-review watch posted a byte-for-byte
			// duplicate review 76s after a secondary-rate-limit error
			// (2026-08-19 dogfood session, joeblackwaslike/ai-listings).
			// Check server state before assuming nothing landed, on every
			// failure. Only a *confirmed* absence (checked: true, reviewId:
			// null) is safe to retry against — if the check itself couldn't
			// complete, we genuinely don't know whether the POST above
			// landed, and guessing "probably not" is exactly the assumption
			// that caused the original bug. Refuse to retry in that case
			// rather than risk a duplicate; the outer catch in
			// maybeSubmitReview still preserves the findings via a fallback
			// comment, so nothing is silently lost.
			const lookup = await findMatchingReview(octokit, params, postMarker);
			if (!lookup.checked) {
				throw new Error(
					`Cannot verify whether the review POST landed after this failure; refusing to retry to avoid a possible duplicate.`,
					{ cause: error },
				);
			}
			if (lookup.reviewId !== null) {
				console.log(
					"review POST reported an error but the review already exists on GitHub — not retrying",
					{ existingId: lookup.reviewId },
				);
				return lookup.reviewId;
			}

			if (attempt < maxAttempts - 1) {
				await sleep(delays[attempt] ?? 0);
			}
		}
	}
	throw lastError;
}

const FALLBACK_COMMENT_CHARS = 3000;
const FALLBACK_TOTAL_CHARS = 60000;
const ERROR_MESSAGE_CHARS = 500;
const FALLBACK_BODY_CHARS = 40000;

export function buildFallbackCommentBody(
	review: ReviewDecision,
	err: unknown,
	commentPrefix: string,
): string {
	const errorMessage = (err instanceof Error ? err.message : String(err)).slice(
		0,
		ERROR_MESSAGE_CHARS,
	);

	const reviewBody =
		review.body.length > FALLBACK_BODY_CHARS
			? `${review.body.slice(0, FALLBACK_BODY_CHARS)}\n\n… (truncated)`
			: review.body;

	const inlineBlocks = review.comments.map((c) => {
		const full = neutralizeModelText(c.body);
		const text =
			full.length > FALLBACK_COMMENT_CHARS
				? `${full.slice(0, FALLBACK_COMMENT_CHARS)} … (truncated)`
				: full;
		const fence = fenceFor(text);
		return ["", `\`${c.path}:${c.line}\``, fence, text, fence].join("\n");
	});
	const inlineBudget = Math.max(
		0,
		FALLBACK_TOTAL_CHARS -
			reviewBody.length -
			errorMessage.length -
			commentPrefix.length -
			500,
	);
	const shownBlocks: string[] = [];
	let used = 0;
	for (const block of inlineBlocks) {
		if (used + block.length > inlineBudget) break;
		shownBlocks.push(block);
		used += block.length;
	}
	const omitted = inlineBlocks.length - shownBlocks.length;
	const inlineSection =
		review.comments.length > 0
			? [
					"",
					"**Inline comments** (could not be anchored — listed by location):",
					...shownBlocks,
					...(omitted > 0
						? [
								"",
								`${omitted} more inline comment${omitted === 1 ? "" : "s"} omitted to fit GitHub's comment size limit.`,
							]
						: []),
				]
			: [];

	return [
		`⚠️ **[${commentPrefix}] Review API error — findings preserved below**`,
		"",
		`The review could not be posted after 3 attempts. Last error: \`${errorMessage}\``,
		"",
		"---",
		"",
		reviewBody,
		...inlineSection,
	].join("\n");
}

type PullRequestWebhookPayload = {
	action: string;
	installation?: { id: number };
	sender?: { login: string; type: string };
	number: number;
	pull_request: {
		draft: boolean;
		head: { sha: string };
		additions: number;
		deletions: number;
		changed_files: number;
		title: string;
		body: string | null;
		author_association?: string;
	};
	repository: {
		name: string;
		owner: { login: string };
	};
};

type IssueCommentWebhookPayload = {
	action: string;
	installation?: { id: number };
	issue: {
		number: number;
		pull_request?: { url: string };
	};
	comment: {
		body: string;
		author_association: string;
	};
	repository: {
		name: string;
		owner: { login: string };
	};
};

export type PullRequestDetails = {
	draft: boolean;
	head: { sha: string };
	additions: number;
	deletions: number;
	changed_files: number;
	title: string;
	body: string | null;
	labels?: Array<{ name: string }>;
};

let kvSingleton: KvClient | null = null;
function getKv(): KvClient | null {
	if (kvSingleton) return kvSingleton;
	try {
		kvSingleton = createUpstashKv();
		return kvSingleton;
	} catch (error) {
		console.error("feedback: KV unavailable — skipping persistence", error);
		return null;
	}
}

/**
 * The observable outcome of a maybeSubmitReview call, distinguishing an
 * actual GitHub post (a review, or a fallback comment that preserves
 * findings) from every path that produced no review at all. Callers like
 * `watchPr` need this to log accurately and to decide whether a commit was
 * "handled" for retry purposes — almost everything except "posted" should be
 * retried on the next cycle at the same SHA, with one deliberate exception:
 * `{status: "skipped", reason: NO_NEW_REVIEW_REASON}` means the triage gate
 * already decided that this exact SHA needs no review, so it must be treated
 * as handled too — retrying it would only repeat that decision. See Bug F.
 *
 * Note: if every retry and the fallback comment all fail, `maybeSubmitReview`
 * throws rather than returning a "posted" outcome — callers must handle both.
 */
export type SubmitReviewOutcome =
	| { status: "posted"; event: "COMMENT" | "REQUEST_CHANGES" | "APPROVE" }
	| { status: "skipped"; reason: string }
	| { status: "rate_limited" }
	| { status: "quota_exhausted" };

/** The one `"skipped"` reason that represents a terminal, already-persisted
 * decision rather than a retryable skip — see `SubmitReviewOutcome`'s doc. */
export const NO_NEW_REVIEW_REASON = "no new review to post";

/** Hard ceiling on pages scanned by {@link hasExistingComment}: scans up to
 * {@link HAS_EXISTING_COMMENT_MAX_PAGES} × {@link HAS_EXISTING_COMMENT_PER_PAGE}
 * = 5,000 comments. In practice the loop exits earlier, as soon as a page
 * returns fewer than per_page items (no more pages) — this cap only exists to
 * bound the loop if GitHub's pagination sentinel misbehaves. Originally 10
 * pages (1,000 comments); codexreviewbot reviewing PR #67 found that on a
 * busy, long-lived watched PR a marker comment could live past page 10, so
 * the cap itself silently defeated the dedup it exists to provide — raised
 * 5x for headroom while still bounding the loop. */
const HAS_EXISTING_COMMENT_MAX_PAGES = 50;
const HAS_EXISTING_COMMENT_PER_PAGE = 100;

/** True when an existing PR comment matches `matcher` — used to dedupe the
 * quota-exhausted/rate-limited warning comments so `watch`'s indefinite
 * retry loop doesn't repost the same warning every cycle. Takes a matcher
 * rather than a literal body because the two callers need different
 * matching semantics: the rate-limited message embeds a reset time that
 * changes between distinct rate-limit windows, so it matches the full body
 * (marker-only matching would suppress a genuinely updated warning as a
 * false duplicate, pinning a stale timestamp in the PR — found by
 * codexreviewbot reviewing PR #67). The quota-exhausted message ALSO embeds
 * `providerLabel(quotaProvider)`, whose value can drift between retries for
 * the SAME underlying condition (e.g. "anthropic" then unset/"unknown") —
 * exact-body matching there would miss the existing comment and repost on
 * every drift, so it matches on the stable marker alone instead. Found by
 * codexreviewbot reviewing PR #67 (PRRT_kwDOSM5cU86Z_xF1 / _xGF).
 * Paginates at `per_page:100` until a page returns fewer than that (no more
 * pages) or a match is found — a single unpaginated page (GitHub's default
 * is only 30) silently missed the match on any busier PR, defeating the
 * dedup exactly on the threads it exists to protect. A malformed or
 * unexpected (non-array) response is treated as "no existing comment"
 * rather than thrown — this is a best-effort dedup check, not a hard
 * dependency of the review itself. */
async function hasExistingComment(
	octokit: Awaited<ReturnType<App["getInstallationOctokit"]>>,
	owner: string,
	repo: string,
	pullNumber: number,
	matcher: (existingBody: string) => boolean,
	appSlug?: string,
): Promise<boolean> {
	for (let page = 1; page <= HAS_EXISTING_COMMENT_MAX_PAGES; page++) {
		// Only the request itself is best-effort — narrowed from wrapping the
		// whole loop so a bug in the LOCAL scan logic below (not the network
		// call) surfaces instead of being silently downgraded to "no existing
		// comment". Found by codexreviewbot reviewing PR #67
		// (PRRT_kwDOSM5cU86Z_cHu / ikk9l).
		let existing: Awaited<ReturnType<typeof octokit.request>>;
		try {
			existing = await octokit.request(
				"GET /repos/{owner}/{repo}/issues/{issue_number}/comments",
				{
					owner,
					repo,
					issue_number: pullNumber,
					per_page: HAS_EXISTING_COMMENT_PER_PAGE,
					page,
				},
			);
		} catch (error) {
			// A network/Octokit failure here must not block the warning it's
			// gating — this is a best-effort dedup check, not a hard dependency.
			// Logs owner/repo/pullNumber/page so a grep for a specific PR's dedup
			// failure actually finds it — found by anthropicreviewbot reviewing
			// PR #67 (PRRT_kwDOSM5cU86Z_7q_).
			console.error(
				`hasExistingComment: list request failed for ${owner}/${repo}#${pullNumber} (page ${page}); proceeding without comment dedup, a warning may be duplicated`,
				error,
			);
			return false;
		}
		const comments = Array.isArray(existing.data)
			? (existing.data as Array<{
					body?: string | null;
					user?: { login?: string } | null;
				}>)
			: [];
		if (!Array.isArray(existing.data)) {
			// Doesn't change the fail-open behavior (still returns false below,
			// same as always) — only makes an otherwise-silent malformed
			// response observable. This is a deliberate best-effort tradeoff
			// (see the function's docstring), raised repeatedly across review
			// passes on this PR; the recurring complaint was specifically that
			// it was silent, not that fail-open is the wrong default. Found by
			// anthropicreviewbot reviewing PR #67 (PRRT_kwDOSM5cU86Z_7rG / _7rT,
			// also PRRT_kwDOSM5cU86Z-uZB / _WHm / _WHr).
			console.warn(
				`hasExistingComment: non-array response for ${owner}/${repo}#${pullNumber} (page ${page}); treating as no comments on this page`,
			);
		}
		if (
			comments.some(
				(c) =>
					c.body != null &&
					isOwnBotLogin(c.user?.login, appSlug) &&
					matcher(c.body),
			)
		) {
			return true;
		}
		if (comments.length < HAS_EXISTING_COMMENT_PER_PAGE) {
			return false;
		}
	}
	return false;
}

const FILE_LIST_UNAVAILABLE_NOTE =
	"subdirectory REVIEW.md files were not read: changed file list unavailable";

const errorStatus = (err: unknown): number | undefined => {
	const status = (err as { status?: unknown } | null)?.status;
	return typeof status === "number" ? status : undefined;
};

/** The PR's changed file paths, which pick the subdirectory `REVIEW.md` files to read. `undefined` when the list cannot be read, so the review falls back to the root file. */
async function listChangedPaths(
	octokit: Pick<Octokit, "paginate">,
	owner: string,
	repo: string,
	pullNumber: number,
): Promise<string[] | undefined> {
	try {
		const files = await octokit.paginate(
			"GET /repos/{owner}/{repo}/pulls/{pull_number}/files",
			{ owner, repo, pull_number: pullNumber, per_page: 100 },
		);
		return files.map((file) => file.filename);
	} catch (error) {
		console.warn(
			"changed file list unavailable; reading only the root REVIEW.md",
			{ owner, repo, pullNumber, status: errorStatus(error) },
		);
		return undefined;
	}
}

async function loadRepoOverrides(args: {
	octokit: RepoConfigOctokit;
	owner: string;
	repo: string;
	reviewer: ReviewerId;
	changedPaths?: readonly string[] | undefined;
	extraRuleNotes?: readonly string[];
	withRules?: boolean;
}): Promise<{
	overrides?: RepoOverrides | undefined;
	note?: string | undefined;
}> {
	const {
		octokit,
		owner,
		repo,
		reviewer,
		changedPaths,
		extraRuleNotes = [],
		withRules = true,
	} = args;
	const deployment = getConfigTree();
	const reviewerConfig = Object.hasOwn(deployment.reviewers, reviewer)
		? deployment.reviewers[reviewer]
		: undefined;
	if (!reviewerConfig?.enabled) return {};
	let head: DefaultBranchHead | undefined;
	try {
		head = await resolveDefaultBranchHead(octokit, owner, repo);
	} catch (error) {
		console.warn("default branch head unavailable", {
			owner,
			repo,
			status: errorStatus(error),
		});
	}
	let fetched: Awaited<ReturnType<typeof fetchRepoConfig>> = {};
	try {
		fetched = await fetchRepoConfig({
			octokit,
			owner,
			repo,
			kv: getKv(),
			...(head && { head }),
		});
	} catch (error) {
		console.warn("repo config fetch failed; using deployment config", {
			owner,
			repo,
			status: errorStatus(error),
		});
	}
	let reviewRules: ReviewRules | undefined;
	if (withRules) {
		let rules: ReviewRules = { files: [], notes: [] };
		try {
			rules = await fetchReviewRules({
				octokit,
				owner,
				repo,
				kv: getKv(),
				changedPaths,
				...(head && { head }),
			});
		} catch (error) {
			console.warn("review rules fetch failed; reviewing without them", {
				owner,
				repo,
				status: errorStatus(error),
			});
			rules = { files: [], notes: ["REVIEW.md could not be read"] };
		}
		const notes = [...rules.notes, ...extraRuleNotes];
		if (rules.files.length > 0 || notes.length > 0)
			reviewRules = { files: rules.files, notes };
	}
	const merged = mergeRepoConfig({
		deployment,
		sources: getLoadedConfig().sources,
		reviewerId: reviewer,
		repo: fetched.config,
	});
	if (merged.ignorePathsRejected)
		console.warn("review.ignorePaths globs too complex; they match nothing", {
			owner,
			repo,
			rejected: merged.ignorePathsRejected,
		});
	return {
		overrides: {
			...merged,
			...(reviewRules && { reviewRules }),
		},
		note: fetched.note,
	};
}

/** What `submitReviewDecision` needs to post a decision. */
export interface SubmitArgs {
	octokit: Octokit;
	owner: string;
	repo: string;
	pullNumber: number;
	headSha: string;
	installationId: number;
	config: AppConfig;
	/** Called the moment findings are live on GitHub, before any later step
	 * that could throw, so the caller keeps its claim even if one does. */
	markPosted: () => void;
}

/** Posts a decision: the review, its check run, the rate-limit and quota
 * comments, stale-thread resolution and feedback persistence. A `"posted"`
 * outcome means findings reached GitHub, as a review or as the fallback
 * comment; any other outcome, or a throw, leaves the caller's claim to be
 * released, except that `markPosted` fires as soon as findings are live, so a
 * later throw keeps the claim. Steps after the review POST should still catch
 * their own errors: a throw there reaches this function's own catch, which
 * posts the fallback comment, so the PR would carry a duplicate. */
export async function submitReviewDecision(
	args: SubmitArgs,
	review: ReviewDecision,
): Promise<SubmitReviewOutcome> {
	const {
		octokit,
		owner,
		repo,
		pullNumber,
		headSha,
		installationId,
		config,
		markPosted,
	} = args;
	if (review.event === "QUOTA_EXHAUSTED") {
		const quotaProvider = review.quotaProvider ?? "unknown";
		const billing = billingUrl(quotaProvider);
		const marker = quotaCommentMarker(legacyProviderOf(config.reviewer));
		const body = [
			marker,
			`⛔ **[${config.reviewCommentPrefix}]** Review couldn't run — **the ${providerLabel(quotaProvider)} account is out of credits.**`,
			"",
			"This will **not** clear on its own and pushing again will not help — it needs payment.",
			"",
			billing
				? `→ ${billing}`
				: "→ Check that provider's billing page — no link is configured for it.",
			"",
			"The review will run normally on the next commit once the balance is topped up.",
		].join("\n");
		// Marker-only match (not full-body) — see hasExistingComment's
		// docstring for why: the quotaProvider-derived label text can drift
		// between retries for the same underlying condition.
		if (
			await hasExistingComment(
				octokit,
				owner,
				repo,
				pullNumber,
				(b) => b.includes(marker),
				config.appSlug,
			)
		) {
			console.log("quota-exhausted comment already posted; not duplicating", {
				owner,
				repo,
				pullNumber,
			});
		} else {
			await octokit.request(
				"POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
				{ owner, repo, issue_number: pullNumber, body },
			);
		}
		console.error("PROVIDER BALANCE EXHAUSTED — payment required", {
			provider: quotaProvider,
			owner,
			repo,
			pullNumber,
			billing,
		});
		return { status: "quota_exhausted" };
	}

	if (review.event === "RATE_LIMITED") {
		const when = review.rateLimitResetAt
			? `resets at ${review.rateLimitResetAt}`
			: review.rateLimitRetryAfterSeconds
				? `retry in ~${review.rateLimitRetryAfterSeconds}s`
				: "will reset shortly";
		const marker = rateLimitCommentMarker(legacyProviderOf(config.reviewer));
		const body = `${marker}\n⚠️ **[${config.reviewCommentPrefix}]** Review couldn't run — the model is rate-limited (input-token budget). Budget ${when}. Push again after that, or it will auto-retry on your next commit.`;
		// A throw here propagates to the outer finally, which releases the
		// claim. Intended: a rate-limited run spent no model budget, so the
		// commit must stay eligible for retry on the next delivery.
		// Matcher: when a stable reset-at timestamp is available, match on
		// marker + that timestamp so a changed window (different resetAt)
		// reposts while the same window always deduplicates.  When only
		// retryAfterSeconds is present the count drifts between calls, so
		// marker-only dedup is the right backstop — it prevents spam
		// without pinning a stale timestamp (ai-review-bot-rg4).
		const resetAt = review.rateLimitResetAt;
		const rateLimitMatcher = resetAt
			? (b: string) => b.includes(marker) && b.includes(resetAt)
			: (b: string) => b.includes(marker);
		if (
			await hasExistingComment(
				octokit,
				owner,
				repo,
				pullNumber,
				rateLimitMatcher,
				config.appSlug,
			)
		) {
			console.log("rate-limit comment already posted; not duplicating", {
				owner,
				repo,
				pullNumber,
			});
		} else {
			await octokit.request(
				"POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
				{
					owner,
					repo,
					issue_number: pullNumber,
					body,
				},
			);
			console.log("posted rate-limit fallback comment", {
				owner,
				repo,
				pullNumber,
				when,
			});
		}
		return { status: "rate_limited" };
	}

	if (
		review.event !== "COMMENT" &&
		review.event !== "REQUEST_CHANGES" &&
		review.event !== "APPROVE"
	) {
		console.error(
			"unexpected review event, skipping review POST",
			review.event,
		);
		return {
			status: "skipped",
			reason: `unexpected review event: ${review.event}`,
		};
	}

	console.log("submitting review", {
		owner,
		repo,
		pullNumber,
		event: review.event,
		inlineComments: review.comments.length,
	});

	try {
		const reviewId = await postReviewWithRetry(octokit, {
			owner,
			repo,
			pullNumber,
			commitId: headSha,
			event: review.event,
			body: review.body,
			comments: review.comments,
		});
		markPosted();
		try {
			await createCheckRun(
				octokit,
				owner,
				repo,
				headSha,
				review,
				config.reviewCommentPrefix,
			);
		} catch (error) {
			console.error("failed to create check run", error);
		}

		try {
			await resolveStaleThreads(octokit, owner, repo, pullNumber, {
				commentPrefix: config.reviewCommentPrefix,
				reviewer: config.reviewer,
				appSlug: config.appSlug,
				resolved: review.resolvedFindings ?? [],
			});
		} catch (error) {
			console.error("failed to resolve stale threads", error);
		}

		if (
			config.feedbackEnabled &&
			review.comments.length > 0 &&
			review.commentProvenance &&
			review.commentProvenance.size > 0
		) {
			try {
				const fbKv = getKv();
				if (fbKv) {
					const stored = await persistPostedComments({
						kv: fbKv,
						octokit,
						owner,
						repo,
						pr: pullNumber,
						reviewId,
						headSha,
						installationId,
						reviewer: config.reviewer,
						provenance: review.commentProvenance,
						nowMs: Date.now(),
					});
					console.log("feedback: recorded posted comments", {
						owner,
						repo,
						pullNumber,
						stored,
					});
				}
				// Corpus capture is independent of the KV buffer: it writes the
				// join target (finding_catalog) that feedback is later matched
				// against, and posts the carrier comment that makes the
				// top-level verdict ratable at all — reviews themselves are
				// not reactable. Failing here must not fail a review that is
				// already published, so it is caught separately from the KV
				// path rather than sharing its catch.
				if (config.improveEnabled) {
					try {
						const captured = await capturePostedReview({
							db: getDb(),
							octokit: octokit as never,
							owner,
							repo,
							pr: pullNumber,
							reviewId,
							headSha,
							reviewer: config.reviewer,
							provenance: review.commentProvenance,
							summary: review.summary,
							commentPrefix: config.reviewCommentPrefix,
							appSlug: config.appSlug,
							postCarrier: config.improveCarrierEnabled,
							// Register the carrier for reaction polling; without
							// this it invites ratings that nothing ever reads.
							onCarrier: async (commentId) => {
								const carrierKv = getKv();
								if (!carrierKv) return;
								const now = Date.now();
								await recordPostedComment(
									carrierKv,
									{
										commentId,
										surface: "carrier",
										provider: legacyProviderOf(config.reviewer),
										reviewer: config.reviewer,
										installationId,
										owner,
										repo,
										pr: pullNumber,
										headSha,
										path: "",
										line: 0,
										skills: [],
										title: "review summary",
										body: "",
										postedAtMs: now,
										expiresAtMs: now + 14 * 24 * 60 * 60 * 1000,
										lastSeenReactions: {},
									},
									now,
								);
							},
						});
						console.log("improve: captured posted review", {
							owner,
							repo,
							pullNumber,
							...captured,
						});
					} catch (error) {
						console.error("improve: corpus capture failed", {
							owner,
							repo,
							pullNumber,
							error:
								error instanceof Error
									? `${error.name}: ${error.message}`
									: String(error),
						});
					}
				}
			} catch (error) {
				// Drop the cached client so a transient failure (network blip, expired
				// token) doesn't poison the warm instance — the next review rebuilds it.
				kvSingleton = null;
				console.error("feedback: failed to record posted comments", error);
			}
		}
	} catch (error) {
		console.error(
			"review POST failed after all retries — posting fallback comment",
			{
				owner,
				repo,
				pullNumber,
				err: error,
			},
		);
		const fallbackBody = buildFallbackCommentBody(
			review,
			error,
			config.reviewCommentPrefix,
		);
		try {
			await octokit.request(
				"POST /repos/{owner}/{repo}/issues/{issue_number}/comments",
				{
					owner,
					repo,
					issue_number: pullNumber,
					body: fallbackBody,
				},
			);
			console.log("fallback comment posted — review findings preserved");
			markPosted();
			// The findings were delivered (as a comment) and the model budget was
			// already spent. Marking posted makes the caller keep its claim, so
			// a redelivery of this same commit can't re-run the agents and
			// double-bill. A new commit gets a fresh claim key and re-reviews.
		} catch (error_) {
			// Nothing was delivered. Rethrow so the caller releases its claim and
			// the commit stays eligible for a retry, and so the invocation is
			// marked failed for observability.
			console.error("failed to post fallback comment", error_);
			throw error;
		}
	}

	// Either the review POST succeeded, or it failed but the fallback comment
	// preserved the findings — both are a real post to GitHub from the caller's
	// perspective.
	return { status: "posted", event: review.event };
}

/** @internal Exported for unit testing only. */
export async function maybeSubmitReview(args: {
	app: App;
	installationId: number;
	owner: string;
	repo: string;
	pullNumber: number;
	pullRequest: PullRequestDetails;
	extraInstructions: string;
	force: boolean;
	config: AppConfig;
	auth?: ResolvedAuth | undefined;
	requestStartedAtMs?: number | undefined;
	/** Owner of the per-commit claim; generated when the caller has no run. */
	runId?: string | undefined;
	/** Opens reviewer tools over a checkout of the PR; see `ReviewContext.openTools`. Only the local watch path supplies it. */
	openTools?: ReviewContext["openTools"] | undefined;
}): Promise<SubmitReviewOutcome> {
	const {
		app,
		installationId,
		owner,
		repo,
		pullNumber,
		pullRequest,
		extraInstructions,
		force,
		config,
		auth,
		requestStartedAtMs,
		openTools,
	} = args;

	if (!config.reviewEnabled) {
		console.log("review skipped: REVIEW_ENABLED is not set to true");
		return { status: "skipped", reason: "REVIEW_ENABLED is not set to true" };
	}

	if (pullRequest.draft) {
		console.log("review skipped: pull request is a draft");
		return { status: "skipped", reason: "pull request is a draft" };
	}

	const headSha = pullRequest.head.sha;
	const octokit = await app.getInstallationOctokit(installationId);

	const changedPaths = await listChangedPaths(octokit, owner, repo, pullNumber);
	const { overrides: repoOverrides, note: repoNote } = await loadRepoOverrides({
		octokit,
		owner,
		repo,
		reviewer: config.reviewer,
		changedPaths,
		extraRuleNotes: changedPaths ? [] : [FILE_LIST_UNAVAILABLE_NOTE],
	});
	if (repoOverrides?.reviewerDisabled) {
		console.log("review skipped: disabled by the repository's override file", {
			owner,
			repo,
			reviewer: config.reviewer,
		});
		return {
			status: "skipped",
			reason: "disabled by the repository's .ai-review.yaml",
		};
	}

	// Idempotency claim: take an atomic lock on this commit BEFORE running the
	// (expensive) agents, so a duplicate, concurrent, or redelivered invocation
	// can't run a second review and double-bill. Skipped when force=true (explicit
	// re-review) and when KV is not configured — in which case we fall back to the
	// marker check inside buildReview.
	// headSha is the only claim-key component sourced loosely from the webhook
	// payload; owner/repo are GitHub-validated names and provider is an internal
	// enum. Redis keys are opaque binary-safe strings (no injection surface), but
	// validate the SHA as defense-in-depth so a malformed value can't produce an
	// odd or colliding claim key — fall back to the marker check if it fails.
	const validSha = /^[0-9a-f]{7,40}$/.test(headSha);
	if (!validSha) {
		console.warn("idempotency claim skipped: headSha is not a valid git SHA", {
			headSha,
		});
	}
	// The per-commit idempotency claim is force-gated (a manual /ai-review
	// intentionally bypasses it) and SHA-gated. Review state comes from GitHub,
	// so buildReview takes no KV client.
	const claimKv = force || !validSha ? null : getKv();
	const claimKey = reviewClaimKey(
		legacyProviderOf(config.reviewer),
		owner,
		repo,
		pullNumber,
		headSha,
	);
	const runId = args.runId ?? newRunId();
	let claimed = false;
	if (claimKv) {
		try {
			claimed = await acquireReviewClaim(
				claimKv,
				claimKey,
				runId,
				REVIEW_CLAIM_TTL_SECONDS,
			);
			if (!claimed) {
				console.log("review skipped: commit already claimed by another run", {
					owner,
					repo,
					pullNumber,
					headSha,
				});
				return {
					status: "skipped",
					reason: "commit already claimed by another run",
				};
			}
		} catch (error) {
			// A KV blip must not block reviews — fall back to the marker check.
			console.error(
				"idempotency claim failed — proceeding without lock",
				error,
			);
		}
	}

	// Releases the idempotency claim. Called from the finally below on every path
	// that does NOT post a review — a skip, a rate-limit, an invalid event, or ANY
	// thrown error (e.g. buildReview failing) — so a transient failure can't lock
	// this commit out of re-review until the TTL expires. No-op when we never held
	// the claim (KV absent, force=true, or setNx threw).
	const releaseClaim = async () => {
		if (claimKv && claimed) {
			const released = await releaseReviewClaim(claimKv, claimKey, runId).catch(
				(error) => {
					// Non-fatal — the claim still auto-expires via TTL — but log it so a
					// stuck claim from a KV outage is diagnosable rather than silent.
					console.error("failed to release review claim", {
						claimKey,
						delErr: error,
					});
				},
			);
			if (released === false) {
				console.warn(
					"review claim was not released: not owned or already gone",
					{
						claimKey,
						runId,
					},
				);
			}
		}
	};

	// Everything below runs while holding the claim. On a successful post we keep
	// the claim (reviewPosted) and let it expire via TTL; the posted "Reviewed
	// commit:" marker then becomes the durable dedup.
	let reviewPosted = false;
	let review: Awaited<ReturnType<typeof buildReview>> | null = null;
	try {
		await primePrices({ kv: getKv() });
		review = await buildReview({
			octokit,
			owner,
			repo,
			pullNumber,
			headSha,
			title: pullRequest.title,
			body: pullRequest.body,
			additions: pullRequest.additions,
			deletions: pullRequest.deletions,
			changedFiles: pullRequest.changed_files,
			labels: pullRequest.labels?.map((l) => l.name) ?? [],
			commentPrefix: config.reviewCommentPrefix,
			appSlug: config.appSlug,
			extraInstructions,
			force,
			reviewer: config.reviewer,
			feedbackEnabled: config.feedbackEnabled,
			getKv,
			agentConcurrency: config.agentConcurrency,
			agentBudgetMs: config.agentBudgetMs,
			requestStartedAtMs,
			diffBudgetChars: config.diffBudgetChars,
			tier2Enabled: config.tier2Enabled,
			auth,
			...(openTools ? { openTools } : {}),
			repoOverrides,
			repoNote,
			recordDiscards: config.improveEnabled
				? async (discards) =>
						persistDiscards({
							db: getDb(),
							owner,
							repo,
							pr: pullNumber,
							headSha,
						})(discards)
				: undefined,
		});

		if (!review) {
			return { status: "skipped", reason: NO_NEW_REVIEW_REASON };
		}

		const outcome = await submitReviewDecision(
			{
				octokit,
				owner,
				repo,
				pullNumber,
				headSha,
				installationId,
				config,
				markPosted: () => {
					reviewPosted = true;
				},
			},
			review,
		);
		reviewPosted = reviewPosted || outcome.status === "posted";
		return outcome;
	} catch (error) {
		// hs1: buildReview throws when EVERY agent fails (e.g. an invalid provider
		// API key or an exhausted usage limit — see review.ts "All review agents
		// failed"). GitHub already returned 202 for the webhook, so without surfacing
		// this the run vanishes with zero signal on the PR — the silent failure that
		// hid a multi-day provider outage. Post a best-effort comment when NO review
		// was produced; the finally still releases the claim so the next push retries.
		// A POST-path failure (review already built) was surfaced by the inner
		// fallback above, so skip it here to avoid a double comment.
		if (!review) {
			console.error("buildReview failed — surfacing the failure on the PR", {
				owner,
				repo,
				pullNumber,
				err: error,
			});
			await octokit
				.request("POST /repos/{owner}/{repo}/issues/{issue_number}/comments", {
					owner,
					repo,
					issue_number: pullNumber,
					body:
						error instanceof ReviewTimeBudgetError
							? `⚠️ **[${config.reviewCommentPrefix}]** Review couldn't complete — the time budget ran out before any review agent could start. It will retry on your next commit; maintainers can check the function logs.`
							: `⚠️ **[${config.reviewCommentPrefix}]** Review couldn't complete — an internal or model-provider error occurred (for example an API key or usage-limit problem). It will retry on your next commit; maintainers can check the function logs.`,
				})
				.catch((error_) => {
					console.error("failed to post build-failure comment", error_);
				});
		}
		throw error;
	} finally {
		// Single release point for every non-posting exit from the try above:
		// a buildReview throw, the !review / RATE_LIMITED / unexpected-event
		// returns, and a throw from either fallback-comment POST. reviewPosted is
		// set true only once a review (or a findings-preserving fallback comment)
		// is live on GitHub, so this never releases a claim that produced output.
		if (!reviewPosted) await releaseClaim();
	}
}

// Runs a review that was scheduled via QStash. Fetches the PR once, then
// COALESCES concurrent pushes with a head-SHA staleness check: if the PR head
// has moved past the SHA this message was published for, a newer push already
// owns the review, so this one no-ops ("superseded"). deduplicationId can NOT
// cancel an already-scheduled older-SHA message — this check is the coalescing.
async function runDiffOnlyReview(
	message: ReviewRunMessage,
	app: App,
	config: AppConfig,
	requestStartedAtMs?: number,
): Promise<{ status: "reviewed" | "superseded" }> {
	const { owner, repo, pullNumber, headSha, installationId } = message;
	const octokit = await app.getInstallationOctokit(installationId);
	const pullResponse = await octokit.request(
		"GET /repos/{owner}/{repo}/pulls/{pull_number}",
		{ owner, repo, pull_number: pullNumber },
	);
	const pullRequest = pullResponse.data as PullRequestDetails;
	if (pullRequest.head.sha !== headSha) {
		console.log("skip scheduled review: head moved (superseded)", {
			owner,
			repo,
			pullNumber,
			scheduledSha: headSha,
			currentSha: pullRequest.head.sha,
		});
		return { status: "superseded" };
	}

	await maybeSubmitReview({
		app,
		installationId,
		owner,
		repo,
		pullNumber,
		pullRequest,
		extraInstructions: "",
		force: false,
		config,
		requestStartedAtMs,
		runId: message.runId,
	});
	return { status: "reviewed" };
}

/** Runs a scheduled review. A message flagged `mode: "diff-only"` never enters the
 * sandbox. Otherwise, with the sandbox path on, `runSandboxReview` takes the run
 * (recovering an existing one before any head check) and runs the diff-only
 * review itself when it falls back. */
export async function runScheduledReview(
	message: ReviewRunMessage,
	app: App,
	config: AppConfig,
	requestStartedAtMs?: number,
): Promise<{ status: "reviewed" | "superseded" }> {
	const diffOnly = () =>
		runDiffOnlyReview(message, app, config, requestStartedAtMs);
	if (message.mode === "diff-only" || !sandboxEnabled()) return diffOnly();
	const kv = getKv();
	if (!kv) {
		console.warn("sandbox path off: the key-value store is not available", {
			runId: message.runId,
		});
		return diffOnly();
	}
	let fallbackStatus: "reviewed" | "superseded" = "reviewed";
	let deps: SandboxReviewDeps | null;
	try {
		const { buildSandboxReviewDeps } = await import("./sandbox/wiring.js");
		const octokit = await app.getInstallationOctokit(message.installationId);
		deps = buildSandboxReviewDeps({
			app,
			octokit,
			config,
			message,
			kv,
			loadOverrides: (changedPaths) =>
				loadRepoOverrides({
					octokit,
					owner: message.owner,
					repo: message.repo,
					reviewer: config.reviewer,
					changedPaths,
				}),
			diffOnly: async () => {
				fallbackStatus = (await diffOnly()).status;
				return fallbackStatus;
			},
			requestStartedAtMs,
		});
		if (deps) await primePrices({ kv });
	} catch (error) {
		console.error("sandbox setup failed; running the diff-only review", {
			runId: message.runId,
			error,
		});
		return diffOnly();
	}
	if (!deps) return diffOnly();
	const { runSandboxReview } = await import("./sandbox/run-sandbox-review.js");
	const outcome = await runSandboxReview(deps, message);
	if (outcome === "fallback") return { status: fallbackStatus };
	return { status: outcome === "superseded" ? "superseded" : "reviewed" };
}

function registerHandlers(app: App, configFn: () => Promise<AppConfig>) {
	app.webhooks.on(
		[
			"pull_request.opened",
			"pull_request.reopened",
			"pull_request.synchronize",
			"pull_request.ready_for_review",
		],
		async ({ payload }) => {
			const requestStartedAtMs = Date.now();
			const prPayload = payload as PullRequestWebhookPayload;

			const installationId = prPayload.installation?.id;
			if (!installationId) {
				throw new Error("Webhook payload did not include an installation id");
			}

			const config = await configFn();
			const owner = prPayload.repository.owner.login;
			const repo = prPayload.repository.name;
			const pullNumber = prPayload.number;
			const delayMs = selectReviewDelayMs(prPayload.action, config);

			// Publish a delayed review-run callback to QStash and return immediately
			// — don't burn the function's maxDuration budget sleeping in-process.
			// The /api/github/review-run endpoint invokes runScheduledReview after
			// the delay.
			const message: ReviewRunMessage = {
				reviewer: config.reviewer,
				provider: legacyProviderOf(config.reviewer),
				owner,
				repo,
				pullNumber,
				headSha: prPayload.pull_request.head.sha,
				action: prPayload.action,
				installationId,
				runId: newRunId(),
				...(prPayload.pull_request.author_association
					? { authorAssociation: prPayload.pull_request.author_association }
					: {}),
				...(prPayload.sender
					? {
							sender: {
								login: prPayload.sender.login,
								type: prPayload.sender.type,
							},
						}
					: {}),
			};
			const scheduled = await scheduleReview(config, message, delayMs / 1000);
			if (scheduled) {
				console.log("scheduled review via QStash", {
					messageId: scheduled.messageId,
					owner,
					repo,
					pullNumber,
					delaySeconds: delayMs / 1000,
				});
				return;
			}

			// QStash unconfigured → fall back to today's inline behavior so a review
			// is never dropped.
			if (delayMs > 0) {
				console.log(`delaying review by ${delayMs / 1000}s (inline fallback)`, {
					owner,
					repo,
					pullNumber,
					action: prPayload.action,
				});
				await sleep(delayMs);
			}
			await maybeSubmitReview({
				app,
				installationId,
				owner,
				repo,
				pullNumber,
				pullRequest: prPayload.pull_request,
				extraInstructions: "",
				force: false,
				config,
				requestStartedAtMs,
				runId: message.runId,
			});
		},
	);

	app.webhooks.on("issue_comment.created", async ({ payload }) => {
		const requestStartedAtMs = Date.now();
		const config = await configFn();
		const commentPayload = payload as IssueCommentWebhookPayload;

		console.log("issue_comment.created received", {
			association: commentPayload.comment.author_association,
			isPR: !!commentPayload.issue.pull_request,
			body: commentPayload.comment.body.slice(0, 100),
			reviewEnabled: config.reviewEnabled,
			reviewCommand: config.reviewCommand,
		});

		if (!commentPayload.issue.pull_request) {
			console.log("skip: not a PR comment");
			return;
		}

		if (
			!isTrustedAuthorAssociation(commentPayload.comment.author_association)
		) {
			console.log(
				"skip: untrusted association",
				commentPayload.comment.author_association,
			);
			return;
		}

		const installationId = commentPayload.installation?.id;
		const owner = commentPayload.repository.owner.login;
		const repo = commentPayload.repository.name;
		let commandName = config.reviewCommand;
		let repoCommand = false;
		if (installationId && commentPayload.comment.body.trim().startsWith("/")) {
			try {
				const { overrides } = await loadRepoOverrides({
					octokit: await app.getInstallationOctokit(installationId),
					owner,
					repo,
					reviewer: config.reviewer,
					withRules: false,
				});
				if (overrides?.command) {
					commandName = overrides.command;
					repoCommand = true;
				}
			} catch (error) {
				console.warn("repo command lookup failed; using deployment command", {
					owner,
					repo,
					status: errorStatus(error),
				});
			}
		}

		const command = parseReviewCommand(
			commentPayload.comment.body,
			commandName,
			{ wholeToken: repoCommand },
		);
		if (!command) {
			console.log("skip: command not matched", {
				body: commentPayload.comment.body,
				reviewCommand: commandName,
			});
			return;
		}

		console.log("command matched, proceeding with review", command);

		if (!installationId) {
			throw new Error("Webhook payload did not include an installation id");
		}

		const pullNumber = commentPayload.issue.number;
		const octokit = await app.getInstallationOctokit(installationId);
		const pullResponse = await octokit.request(
			"GET /repos/{owner}/{repo}/pulls/{pull_number}",
			{
				owner,
				repo,
				pull_number: pullNumber,
			},
		);

		await maybeSubmitReview({
			app,
			installationId,
			owner,
			repo,
			pullNumber,
			pullRequest: pullResponse.data as PullRequestDetails,
			extraInstructions: command.extraInstructions,
			force: command.force,
			config,
			requestStartedAtMs,
		});
	});

	app.webhooks.onError((error) => {
		console.error("GitHub App webhook error", error);
	});
}

const reviewerApps = new WeakMap<object, Map<ReviewerId, App>>();

export function getReviewerGitHubApp(id: ReviewerId): App {
	const tree = getConfigTree();
	let apps = reviewerApps.get(tree);
	if (!apps) {
		apps = new Map();
		reviewerApps.set(tree, apps);
	}
	const cached = apps.get(id);
	if (cached) return cached;

	const { ready, missing } = reviewerReadiness(id, "hosted");
	if (!ready) throw new ReviewerNotReadyError(id, missing);

	const config = getReviewerAppConfig(id);
	const app = new App({
		appId: config.appId,
		privateKey: config.privateKey,
		webhooks: { secret: config.webhookSecret },
	});
	registerHandlers(app, () => getLiveReviewerAppConfig(id));
	apps.set(id, app);
	return app;
}
