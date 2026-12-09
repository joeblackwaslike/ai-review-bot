import { describe, expect, it } from "vitest";
import { resolveProviderCredentials } from "../providers/credentials.js";
import { PROVIDER_NAMES } from "../providers/names.js";
import { PLACEHOLDER_KEY, seedPlaceholderKeys } from "./placeholder-keys.js";

describe("seedPlaceholderKeys", () => {
	it("gives every provider a key value the SDK can start with", () => {
		const env: Record<string, string | undefined> = {};

		seedPlaceholderKeys(env);

		for (const provider of PROVIDER_NAMES)
			expect(resolveProviderCredentials(provider, env).apiKey).toBe(
				PLACEHOLDER_KEY,
			);
	});

	it("never replaces a value that is already set", () => {
		const env: Record<string, string | undefined> = {
			ANTHROPIC_API_KEY: "real",
		};

		seedPlaceholderKeys(env);

		expect(resolveProviderCredentials("anthropic", env).apiKey).toBe("real");
	});

	it("treats a blank value as unset", () => {
		const env: Record<string, string | undefined> = { OPENAI_API_KEY: "  " };

		seedPlaceholderKeys(env);

		expect(resolveProviderCredentials("openai", env).apiKey).toBe(
			PLACEHOLDER_KEY,
		);
	});
});
