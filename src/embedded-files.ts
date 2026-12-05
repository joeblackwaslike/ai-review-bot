const embedded: Readonly<Record<string, string>> = {};

/** Text of a repository file baked into a bundle at build time, keyed by its path from the repo root, or undefined when running from source. */
export function embeddedText(key: string): string | undefined {
	return embedded[key];
}
