export const FORBIDDEN_PACKAGES = ["@vercel/sandbox", "octokit", "@octokit/*"];
export const FORBIDDEN_EXTERNALS = [
	"@vercel/sandbox",
	"@vercel/sandbox/*",
	"octokit",
	"octokit/*",
	"@octokit/*",
];

const SPECIFIER = String.raw`(?:@vercel\/sandbox|octokit|@octokit\/[^"'/]+)(?:\/[^"']*)?`;
const IMPORT_OF_FORBIDDEN = new RegExp(
	String.raw`(?:\bfrom|\bimport|\brequire)\s*\(?\s*["']${SPECIFIER}["']`,
	"g",
);

/** Every static, bare, dynamic or `require` import of a package the sandbox job must not hold, subpaths included. */
export function forbiddenImports(source: string): string[] {
	return source.match(IMPORT_OF_FORBIDDEN) ?? [];
}
