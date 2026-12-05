const SENSITIVE_NAMES = new Set([
	"id_rsa",
	"id_ed25519",
	"id_ecdsa",
	"id_dsa",
	".envrc",
	".pgpass",
	".htpasswd",
	".dockercfg",
	".yarnrc.yml",
	".s3cfg",
	"terraform.tfstate.backup",
	"secrets.yaml",
	"secrets.yml",
	".npmrc",
	".pypirc",
	".netrc",
	".git-credentials",
	"secrets.json",
	"credentials.json",
]);
const SENSITIVE_EXTENSIONS = [
	".pem",
	".key",
	".p12",
	".pfx",
	".jks",
	".keystore",
	".p8",
	".ppk",
	".tfvars",
	".tfvars.json",
	".tfstate",
];
const ENV_TEMPLATE = /^\.env\.(example|sample|template|dist)$/;
const SENSITIVE_PAIRS: ReadonlyArray<readonly [string, string]> = [
	[".aws", "credentials"],
	[".docker", "config.json"],
	[".kube", "config"],
];

/** True when a repo path names a credential file the reviewer tools must never return or search. Matches case-insensitively on path components; an absolute path, a backslash or a `..` segment counts as sensitive. */
export function isSensitivePath(path: string): boolean {
	if (path.startsWith("/") || path.includes("\\")) return true;
	const segments = path
		.toLowerCase()
		.split("/")
		.filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) return true;
	const name = segments.at(-1) ?? "";
	const parent = segments.at(-2);
	if (name === ".env") return true;
	if (name.startsWith(".env.")) return !ENV_TEMPLATE.test(name);
	if (SENSITIVE_NAMES.has(name)) return true;
	if (SENSITIVE_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
	return SENSITIVE_PAIRS.some(([dir, file]) => parent === dir && name === file);
}
