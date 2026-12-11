import type { BlobReader } from "./types.js";

export const SENSITIVE_NAMES = new Set([
	".envrc",
	".dev.vars",
	".npmrc",
	".pypirc",
	".netrc",
	"_netrc",
	".git-credentials",
	".pgpass",
	".htpasswd",
	".dockercfg",
	".yarnrc",
	".yarnrc.yml",
	".s3cfg",
	".terraformrc",
	".vault-token",
	".boto",
	".my.cnf",
	".sentryclirc",
	"rclone.conf",
	"deploy_key",
	"kubeconfig",
	"admin.conf",
	"secrets.json",
	"secrets.yaml",
	"secrets.yml",
	"secrets.toml",
	"credentials.json",
	"serviceaccountkey.json",
	"application_default_credentials.json",
	"wp-config.php",
	"keystore.properties",
]);
export const SENSITIVE_EXTENSIONS = [
	".pem",
	".key",
	".p12",
	".pfx",
	".jks",
	".keystore",
	".p8",
	".ppk",
	".kdbx",
	".ovpn",
	".tfvars",
	".tfvars.json",
];
export const SENSITIVE_DIRS = new Set([
	".ssh",
	".aws",
	".gnupg",
	".kube",
	".docker",
	".azure",
	".secrets",
]);
const SOURCE_NAME =
	/\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|rb|swift|md|rst)$/;
const SENSITIVE_DIR_PAIRS: readonly (readonly [string, string])[] = [
	[".config", "gcloud"],
	[".config", "gh"],
];
const BACKUP_SUFFIX = /(~|\.(bak|orig|old|save|swp|tmp))+$/;
const ENV_FILE = /^\.env(rc)?([._-]|$)|\.env$/;
const ENV_STAGE =
	/\.env\.(local|development|dev|production|prod|staging|test)$/;
const ENV_TEMPLATE = /^\.env(rc)?(\.[^.]+)?\.(example|sample|template|dist)$/;
const KEY_NAME = /^id_(rsa|ed25519|ecdsa|dsa)($|[._])/;
const GPG_NAME = /(secring|private|secret)[^/]*\.(gpg|asc)$/;
const SERVICE_ACCOUNT = /^(service-?account.*|client_secret.*)\.json$/;
const SCHEMA_JSON = /\.schema\.json$/;
const LEFT = "(?<![A-Za-z0-9])";
const SECRET_CONTENT = new RegExp(
	[
		"-----BEGIN [A-Z ]*PRIVATE KEY( BLOCK)?-----",
		`${LEFT}AKIA(?!IOSFODNN7EXAMPLE)[0-9A-Z]{16}`,
		`${LEFT}gh[pousr]_[A-Za-z0-9]{20,}`,
		`${LEFT}github_pat_[A-Za-z0-9_]{22,}`,
		`${LEFT}xox[abprsec]-[A-Za-z0-9-]{10,}`,
		`${LEFT}sk-[A-Za-z0-9_-]{32,}`,
		`${LEFT}sk_live_[A-Za-z0-9]{16,}`,
		`${LEFT}rk_live_[A-Za-z0-9]{16,}`,
		`${LEFT}GOCSPX-[A-Za-z0-9_-]{20,}`,
		`${LEFT}ASIA[0-9A-Z]{16}`,
		`${LEFT}npm_[A-Za-z0-9]{36}`,
		`${LEFT}xapp-[A-Za-z0-9-]{10,}`,
	].join("|"),
);

const isEnvName = (name: string): boolean =>
	!ENV_TEMPLATE.test(name) && (ENV_FILE.test(name) || ENV_STAGE.test(name));

function nameIsSensitive(name: string, parent: string | undefined): boolean {
	if (ENV_TEMPLATE.test(name)) return false;
	if (isEnvName(name) || SENSITIVE_NAMES.has(name)) return true;
	if (
		KEY_NAME.test(name) &&
		!name.endsWith(".pub") &&
		!SOURCE_NAME.test(name)
	) {
		return true;
	}
	if (name.includes(".tfstate")) return true;
	if (SENSITIVE_EXTENSIONS.some((ext) => name.endsWith(ext))) return true;
	if (GPG_NAME.test(name)) return true;
	if (SERVICE_ACCOUNT.test(name)) return !name.endsWith(".schema.json");
	if (parent === ".cargo" && name.startsWith("credentials")) return true;
	return parent === ".gem" && name === "credentials";
}

/** True when a repo path names a credential file the reviewer tools must never return or search. Matches case-insensitively on path components after stripping backup suffixes; a credential directory segment blocks everything under it, and an absolute path, a backslash or a `..` segment counts as sensitive. */
export function isSensitivePath(path: string): boolean {
	if (path.startsWith("/") || path.includes("\\")) return true;
	const segments = path
		.toLowerCase()
		.split("/")
		.map((s) => s.replace(BACKUP_SUFFIX, ""))
		.filter((s) => s !== "" && s !== ".");
	if (segments.includes("..")) return true;
	if (segments.some((s) => SENSITIVE_DIRS.has(s))) return true;
	const pairHit = segments.some((s, i) =>
		SENSITIVE_DIR_PAIRS.some(
			([dir, next]) => s === dir && segments[i + 1] === next,
		),
	);
	if (pairHit) return true;
	if (segments.slice(0, -1).some(isEnvName)) return true;
	const name = segments.at(-1) ?? "";
	if (segments.includes("secrets") && !SOURCE_NAME.test(name)) return true;
	return nameIsSensitive(name, segments.at(-2));
}

/** True when text holds a private key block or a well-known provider token. */
export const containsSecret = (text: string): boolean =>
	SECRET_CONTENT.test(text);

function decodeUtf16(bytes: Buffer): string | undefined {
	if (bytes.length < 2) return undefined;
	if (bytes[0] === 0xff && bytes[1] === 0xfe) {
		return bytes.subarray(2).toString("utf16le");
	}
	if (bytes[0] === 0xfe && bytes[1] === 0xff) {
		const body = Buffer.from(bytes.subarray(2));
		return body
			.subarray(0, body.length - (body.length % 2))
			.swap16()
			.toString("utf16le");
	}
	return undefined;
}

/** True when file bytes hold a secret as UTF-8 or, for a BOM-marked file, as the UTF-16 text ripgrep would search. */
export function bytesHoldSecret(bytes: Buffer): boolean {
	if (containsSecret(bytes.toString("utf8"))) return true;
	const decoded = decodeUtf16(bytes);
	return decoded !== undefined && containsSecret(decoded);
}

/** Wraps a BlobReader so a sensitive path reads as missing and never reaches the inner reader. */
export function withoutSensitive(blobs: BlobReader): BlobReader {
	return {
		read: async (ref, path, signal) =>
			isSensitivePath(path)
				? { kind: "missing" }
				: blobs.read(ref, path, signal),
	};
}
