import { providerKeySpec, readSecret } from "../config/env.js";
import { PROVIDER_NAMES } from "../providers/names.js";

export const PLACEHOLDER_KEY = "injected-by-the-sandbox-network-policy";

/**
 * Gives every provider key the job reads a value that is not a secret, so the
 * SDKs start. The sandbox network policy replaces the real key header on the
 * way out, so this value never authenticates anything. A key that is already
 * set is left alone.
 */
export function seedPlaceholderKeys(
	env: Record<string, string | undefined>,
): void {
	for (const provider of PROVIDER_NAMES) {
		const spec = providerKeySpec(provider);
		if (readSecret(spec, env).value) continue;
		env[spec.aliases[0]?.name ?? spec.envName] = PLACEHOLDER_KEY;
	}
}
