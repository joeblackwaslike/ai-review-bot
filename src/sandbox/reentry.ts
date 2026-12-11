import type { AppConfig } from "../config.js";
import {
	fallbackDedupId,
	type ReviewRunMessage,
	scheduleReview,
} from "../scheduler.js";

type Publish = typeof scheduleReview;

export interface Reentry {
	/** Publishes this run's own message again at `atMs`. False when QStash could not take it. */
	at(atMs: number, tag: string): Promise<boolean>;
	/** Publishes the run's diff-only handoff under its own dedupe id. False when QStash could not take it. */
	diffOnly(): Promise<boolean>;
}

const safe = (text: string) => text.replaceAll(/[^A-Za-z0-9_-]/g, "-");

/** Delayed same-run messages. Each re-entry gets its own dedupe id, because
 * QStash would otherwise drop it as a duplicate of the original delivery. */
export function createReentry(
	config: AppConfig,
	message: ReviewRunMessage,
	options: { now?: () => number; publish?: Publish } = {},
): Reentry {
	const now = options.now ?? Date.now;
	const publish = options.publish ?? scheduleReview;
	return {
		async at(atMs, tag) {
			const delaySeconds = Math.max(0, Math.ceil((atMs - now()) / 1000));
			const sent = await publish(config, message, delaySeconds, {
				dedupeId: safe(`${message.runId}-${tag}-${atMs}`),
			});
			return sent !== null;
		},
		async diffOnly() {
			const sent = await publish(config, { ...message, mode: "diff-only" }, 0, {
				dedupeId: fallbackDedupId(message),
			});
			return sent !== null;
		},
	};
}
