import { REVIEWER_TUNING } from "../reviewer-tuning.js";

type Env = Record<string, string | undefined>;

/**
 * The sandbox path runs only with tools on and a runner image set. Kept apart
 * from the wiring so checking the flag never loads the sandbox SDK.
 */
export function sandboxEnabled(env: Env = process.env): boolean {
	return REVIEWER_TUNING.toolLoop && Boolean(env.RUNNER_IMAGE?.trim());
}
