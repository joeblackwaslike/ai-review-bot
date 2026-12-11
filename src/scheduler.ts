import { Client, Receiver } from "@upstash/qstash";
import type { AppConfig } from "./config.js";
import {
	legacyProviderOf,
	type ReviewerId,
	reviewerFromLegacy,
} from "./reviewer-id.js";

export interface ReviewRunMessage {
	reviewer?: ReviewerId;
	provider?: string;
	owner: string;
	repo: string;
	pullNumber: number;
	headSha: string;
	action: string;
	installationId: number;
	runId: string;
	sender?: {
		login: string;
		type: string;
		permission?: "admin" | "write" | "read" | "none";
	};
	authorAssociation?: string;
	mode?: "sandbox" | "diff-only";
}

export function reviewerOfMessage(
	message: ReviewRunMessage,
): ReviewerId | null {
	if (typeof message.reviewer === "string" && message.reviewer !== "") {
		return message.reviewer;
	}
	if (message.provider === "anthropic" || message.provider === "openai") {
		return reviewerFromLegacy(message.provider);
	}
	return null;
}

// QStash rejects ':' (and other punctuation) in deduplicationId — the original
// "provider:owner/repo:pr:sha" form failed EVERY publish with
// `DeduplicationId cannot contain ':'`, silently forcing the inline fallback.
// Build the id from QStash-safe chars only ([A-Za-z0-9_-]); it still uniquely
// keys (provider, owner, repo, pr, headSha) to dedup webhook redeliveries.
export function dedupId(message: ReviewRunMessage): string {
	return `${reviewerOfMessage(message)}-${message.owner}-${message.repo}-${message.pullNumber}-${message.headSha}`.replaceAll(
		/[^A-Za-z0-9_-]/g,
		"-",
	);
}

/** Dedupe id for the fallback handoff of a run; differs from `dedupId` so QStash
 * does not swallow it, and stays within [A-Za-z0-9_-]. */
export function fallbackDedupId(message: ReviewRunMessage): string {
	return `${message.runId}-fallback`.replaceAll(/[^A-Za-z0-9_-]/g, "-");
}

export function reviewRunCallbackUrl(
	config: Pick<AppConfig, "publicUrl">,
): string {
	// Strip any trailing slash so the publish URL and the verify URL are
	// byte-identical however PUBLIC_URL is written — QStash signs this exact
	// string into the JWT, so a stray "//" would break Receiver.verify.
	const origin = (config.publicUrl ?? "").trim().replace(/\/+$/, "");
	return `${origin}/api/github/review-run`;
}

// Publish a delayed review-run callback. Returns null when QStash can't be used
// — either the config is incomplete OR the publish itself fails — so the caller
// always falls back to running the review inline. NEVER silently drops a review.
export async function scheduleReview(
	config: AppConfig,
	message: ReviewRunMessage,
	delaySeconds: number,
	options: { dedupeId?: string } = {},
): Promise<{ messageId: string } | null> {
	// Require the FULL config (token, public URL, AND both signing keys) before
	// publishing. A partial config would publish a message the callback can't
	// verify (401) — dropping the review with no inline fallback. Treating partial
	// config as "unconfigured" keeps the symmetric inline fallback path.
	if (
		!config.qstashToken ||
		!config.publicUrl ||
		!config.qstashCurrentSigningKey ||
		!config.qstashNextSigningKey
	)
		return null;
	// QStash is region-specific. Pass the region endpoint explicitly so a
	// US-region account isn't routed to the SDK's EU default (qstash.upstash.io),
	// which fails publishing with "user not found in this region". Omitting
	// baseUrl when unset lets the SDK fall back to its default + QSTASH_URL env.
	const client = new Client(
		config.qstashUrl
			? { token: config.qstashToken, baseUrl: config.qstashUrl }
			: { token: config.qstashToken },
	);
	const delay = Math.floor(delaySeconds);
	const reviewer = reviewerOfMessage(message);
	const body: ReviewRunMessage = reviewer
		? { ...message, reviewer, provider: legacyProviderOf(reviewer) }
		: message;
	try {
		const res = await client.publishJSON({
			url: reviewRunCallbackUrl(config),
			body,
			...(delay > 0 ? { delay } : {}),
			// Dedups GitHub webhook REDELIVERIES of the same push only. Cross-push
			// coalescing is handled by the head-SHA staleness check in the callback —
			// deduplicationId cannot cancel an already-scheduled older-SHA message.
			deduplicationId: options.dedupeId ?? dedupId(message),
			// Cap retries: the callback returns 500 on a failed review so QStash
			// retries, but a review releases its idempotency claim on failure, so each
			// retry RE-RUNS the full agent suite (~8 with Tier 2 on). One retry covers
			// a transient blip without fanning out model spend on a flapping provider.
			retries: 1,
		});
		return { messageId: res.messageId };
	} catch (error) {
		// Publish failed (QStash outage / network). Fall back to the inline review
		// path instead of dropping the review. The per-(pr,headSha) idempotency
		// claim in maybeSubmitReview still guards against a double-post.
		console.error("QStash publish failed; falling back to inline review", {
			provider: message.provider,
			owner: message.owner,
			repo: message.repo,
			pullNumber: message.pullNumber,
			error,
		});
		return null;
	}
}

export async function verifyQStashSignature(
	config: Pick<
		AppConfig,
		"qstashCurrentSigningKey" | "qstashNextSigningKey" | "publicUrl"
	>,
	rawBody: string,
	signature: string,
): Promise<boolean> {
	if (
		!config.qstashCurrentSigningKey ||
		!config.qstashNextSigningKey ||
		!config.publicUrl
	)
		return false;
	const receiver = new Receiver({
		currentSigningKey: config.qstashCurrentSigningKey,
		nextSigningKey: config.qstashNextSigningKey,
	});
	try {
		return await receiver.verify({
			body: rawBody,
			signature,
			url: reviewRunCallbackUrl(config),
		});
	} catch {
		return false;
	}
}
