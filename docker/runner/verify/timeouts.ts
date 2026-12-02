const DEFAULT_VERIFY_TIMEOUT_MS = 120_000;
const SETUP_MARGIN_MS = 10_000;
const CONTAINER_MARGIN_MS = 5_000;

function verifyTimeout(): number {
	const raw = process.env.RUNNER_VERIFY_TIMEOUT_MS;
	if (raw === undefined) return DEFAULT_VERIFY_TIMEOUT_MS;
	const parsed = Number(raw);
	if (
		!Number.isFinite(parsed) ||
		parsed <= SETUP_MARGIN_MS + CONTAINER_MARGIN_MS
	) {
		throw new Error(
			`RUNNER_VERIFY_TIMEOUT_MS must be a number of milliseconds above ${SETUP_MARGIN_MS + CONTAINER_MARGIN_MS}, got "${raw}"`,
		);
	}
	return parsed;
}

export const VERIFY_TIMEOUT_MS = verifyTimeout();
export const SETUP_TIMEOUT_MS = VERIFY_TIMEOUT_MS - SETUP_MARGIN_MS;
export const CONTAINER_TIMEOUT_MS = SETUP_TIMEOUT_MS - CONTAINER_MARGIN_MS;
