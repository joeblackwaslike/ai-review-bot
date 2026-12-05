export const FORBIDDEN_PACKAGES = ["@vercel/sandbox", "octokit", "@octokit/*"];
export const FORBIDDEN_EXTERNALS = [
	"@vercel/sandbox",
	"@vercel/sandbox/*",
	"octokit",
	"octokit/*",
	"@octokit/*",
];

const SPECIFIER = String.raw`(?:@vercel\/sandbox|octokit|@octokit\/[^"'/]+)(?:\/[^"']*)?`;
const QUOTE = "[\"'`]";
const IMPORT_OF_FORBIDDEN = new RegExp(
	String.raw`(?:\bfrom|\b\w*(?:import|require)\w*)\s*\(?\s*${QUOTE}${SPECIFIER}${QUOTE}`,
	"g",
);

/** Every static, bare, dynamic or `require` import of a package the sandbox job must not hold, subpaths included. */
export function forbiddenImports(source: string): string[] {
	return source.match(IMPORT_OF_FORBIDDEN) ?? [];
}
