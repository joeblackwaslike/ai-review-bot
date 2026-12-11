// Credential resolution for the `ai-review` CLI so the globally npm-linked
// binary keeps working when run from a directory outside this repo (no local
// `.env`). See docs/superpowers or ai-review-bot-yyn for the design writeup.
//
// Resolution order per var, only filling a var not already set:
//   1. process.env as already set — never overwritten, resolver skipped entirely.
//   2. macOS Keychain (service KEYCHAIN_SERVICE, one item per var) — the
//      preferred persistent store, same `security` CLI technique src/auth.ts
//      already uses for the Claude Code OAuth token.
//   3. ~/.config/ai-review/.env — last-resort plaintext fallback, only fills
//      whatever the Keychain didn't have.

import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import dotenv from "dotenv";

const execFileAsync = promisify(execFile);

export const KEYCHAIN_SERVICE = "ai-review-cli-credentials";

export const XDG_ENV_PATH = path.join(
	homedir(),
	".config",
	"ai-review",
	".env",
);

/** The identity credentials `ai-review watch` needs to post through the two
 * GitHub App bots. Not the full prod env surface — webhook secrets, QStash,
 * KV, etc. are server-only and never read by CLI code paths. */
export const CLI_CREDENTIAL_VARS = [
	"GITHUB_APP_ID",
	"GITHUB_APP_PRIVATE_KEY",
	"OPENAI_APP_ID",
	"OPENAI_APP_PRIVATE_KEY",
] as const;

export type CliCredentialVar = (typeof CLI_CREDENTIAL_VARS)[number];

export interface CliCredsIO {
	env?: Record<string, string | undefined>;
	readKeychain?: (account: string) => Promise<string | null>;
	writeKeychain?: (account: string, value: string) => Promise<void>;
	deleteKeychain?: (account: string) => Promise<void>;
	readXdgFile?: () => Promise<string | null>;
}

// `security` exits 44 with a stable stderr message for "item not found" and
// rejects with a Node `ENOENT` when the binary itself isn't present (Linux,
// Windows, sandboxed CI — degrade to the XDG fallback rather than erroring).
// Both are expected, common outcomes; anything else is a real failure
// (locked keychain, permission denial, corrupt keychain) that must not be
// swallowed and reported as if it were a routine miss.
export function isItemNotFoundError(err: unknown): boolean {
	return (
		typeof err === "object" &&
		err !== null &&
		(err as { code?: unknown }).code === 44
	);
}

export function isKeychainUnavailableError(err: unknown): boolean {
	if (typeof err !== "object" || err === null) return false;
	const code = (err as { code?: unknown }).code;
	// ENOENT: the `security` binary itself isn't present (Linux, Windows,
	// sandboxed CI). EACCES: it's present but not executable by this process
	// (e.g. a restrictive sandbox) — same practical outcome, degrade to the
	// XDG fallback rather than treating it as a real Keychain failure.
	return code === "ENOENT" || code === "EACCES";
}

function errorMessage(err: unknown): string {
	return err instanceof Error ? err.message : String(err);
}

/** Builds a safe error message for a failed Keychain *write*. `execFile`'s
 * own rejection `.message` embeds the full command line it ran — including
 * the `-w <value>` argument carrying the secret that just failed to write —
 * so `errorMessage()` above must never be used for this path. Only
 * `.stderr` (the `security` tool's own diagnostic output, which never
 * echoes the input value back) is safe to surface. Falls back to a message
 * that names the withholding rather than guessing at a cause. */
function writeErrorMessage(err: unknown): string {
	const stderr =
		typeof err === "object" && err !== null
			? (err as { stderr?: unknown }).stderr
			: undefined;
	if (typeof stderr === "string" && stderr.trim()) return stderr.trim();
	return "no further diagnostic detail available (withheld because the underlying error may embed the secret value)";
}

// The documented private-key value is already the single-line `\n`-escaped
// form (what's in .env, and what the recovery command in the docs
// produces) — pasting *that* into an interactive hidden prompt works fine,
// since it has no real newlines to resolve early on. What doesn't work is
// pasting a raw, unescaped multi-line PEM there: the prompt resolves on the
// first embedded newline and silently stores only the "-----BEGIN...-----"
// line, reporting success on a corrupted credential that only fails later,
// opaquely, in `watch`. Validate the *shape* of the resolved value instead
// of blocking a whole input channel: reject anything that doesn't look like
// a complete PEM after un-escaping, whichever channel it came from.
//
// Heuristic only, not a structural PEM parse: it does not check marker
// order, that BEGIN/END labels match, or that there's a non-empty body
// between them. Its only job is catching the one documented, common failure
// mode above (truncation after the first line) — a value that clears this
// check but is otherwise malformed fails later, at JWT-signing time, with
// its own clear error, not silently.
export function looksLikeCompletePemOneLiner(value: string): boolean {
	const unescaped = value.replaceAll(String.raw`\n`, "\n").trim();
	return unescaped.startsWith("-----BEGIN") && unescaped.includes("-----END");
}

async function defaultReadKeychain(account: string): Promise<string | null> {
	try {
		const { stdout } = await execFileAsync("security", [
			"find-generic-password",
			"-s",
			KEYCHAIN_SERVICE,
			"-a",
			account,
			"-w",
		]);
		return stdout.trim() || null;
	} catch (error) {
		if (!isItemNotFoundError(error) && !isKeychainUnavailableError(error)) {
			process.stderr.write(
				`ai-review: Keychain read failed for ${account}: ${errorMessage(error)}\n`,
			);
		}
		return null;
	}
}

// `-w <value>` puts the credential in this `security` subprocess's own argv
// for its (short) lifetime, regardless of how the caller obtained `value` —
// piped stdin, a hidden prompt, or a positional CLI arg all funnel through
// here identically. `security add-generic-password --help` (or `man
// security`) documents the only non-argv input mode as an interactive
// double-entry prompt read from the controlling terminal (typed twice, not
// piped), which doesn't work for the non-interactive/scripted flow this CLI
// targets — verified directly
// (`security add-generic-password -w` with piped stdin still prompts twice
// via the tty rather than reading the pipe). `src/auth.ts`'s existing
// Keychain writer for the Claude Code OAuth token has the identical
// pattern for the same reason. See docs/cli-and-npm.md's "Residual
// exposure" note.
async function defaultWriteKeychain(
	account: string,
	value: string,
): Promise<void> {
	try {
		await execFileAsync("security", [
			"add-generic-password",
			"-U",
			"-s",
			KEYCHAIN_SERVICE,
			"-a",
			account,
			"-w",
			value,
		]);
	} catch (error) {
		if (isKeychainUnavailableError(error)) {
			throw new Error(
				"macOS Keychain is not available on this platform (the `security` binary was not found). Use ~/.config/ai-review/.env as a fallback instead.",
			);
		}
		throw new Error(
			`Failed to write "${account}" to the Keychain: ${writeErrorMessage(error)}`,
		);
	}
}

async function defaultDeleteKeychain(account: string): Promise<void> {
	try {
		await execFileAsync("security", [
			"delete-generic-password",
			"-s",
			KEYCHAIN_SERVICE,
			"-a",
			account,
		]);
	} catch (error) {
		// Already absent — deleting a credential that isn't there is a no-op,
		// not a failure. Anything else (locked keychain, permission denial,
		// binary missing) must not be swallowed — that's what let `creds unset`
		// previously report "Removed" when nothing was actually removed. The
		// binary-missing case below is translated into a friendlier message
		// rather than rethrown as-is; everything else propagates unchanged.
		if (isItemNotFoundError(error)) return;
		if (isKeychainUnavailableError(error)) {
			throw new Error(
				"macOS Keychain is not available on this platform (the `security` binary was not found).",
			);
		}
		throw new Error(
			`Failed to remove "${account}" from the Keychain: ${errorMessage(error)}`,
		);
	}
}

async function defaultReadXdgFile(): Promise<string | null> {
	try {
		return await readFile(XDG_ENV_PATH, "utf-8");
	} catch (error) {
		// ENOENT (no fallback file configured) is the expected, common case.
		// Anything else — e.g. a permissions error after the docs' recommended
		// `chmod 600` went wrong — is worth a diagnostic rather than silently
		// producing the same "nothing here" result.
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
			process.stderr.write(
				`ai-review: failed to read ${XDG_ENV_PATH}: ${errorMessage(error)}\n`,
			);
		}
		return null;
	}
}

/** Populates `io.env` (defaults to `process.env`) in place, filling only the
 * vars in `CLI_CREDENTIAL_VARS` that aren't already set. Call once at CLI
 * startup, before subcommand dispatch. */
export async function resolveCliCredentials(
	io: CliCredsIO = {},
): Promise<void> {
	const env = io.env ?? process.env;
	const missing = CLI_CREDENTIAL_VARS.filter((v) => !env[v]);
	if (missing.length === 0) return;

	const readKeychain = io.readKeychain ?? defaultReadKeychain;
	for (const v of missing) {
		let value: string | null = null;
		try {
			value = await readKeychain(v);
		} catch (error) {
			// The default reader (defaultReadKeychain) never throws — it already
			// catches every failure internally and returns null — so this catch
			// is only ever reached by an *injected* readKeychain that throws
			// instead. A missing item / `security` not signed in / not installed
			// all degrade to the next tier rather than aborting resolution for
			// every other var — but a genuinely unexpected failure here otherwise
			// surfaces only as an opaque "GITHUB_APP_ID is required" much later,
			// out of `getConfig()`, with no link back to the real cause.
			process.stderr.write(
				`ai-review: credential resolution failed for ${v}: ${errorMessage(error)}\n`,
			);
			value = null;
		}
		if (value) env[v] = value;
	}

	const stillMissing = CLI_CREDENTIAL_VARS.filter((v) => !env[v]);
	if (stillMissing.length === 0) return;

	const readXdgFile = io.readXdgFile ?? defaultReadXdgFile;
	let raw: string | null;
	try {
		raw = await readXdgFile();
	} catch (error) {
		process.stderr.write(
			`ai-review: XDG fallback file read failed: ${errorMessage(error)}\n`,
		);
		raw = null;
	}
	if (!raw) return;

	// dotenv parses line-by-line, so an unquoted multi-line PEM block would
	// only capture its first line. docs/cli-and-npm.md requires the
	// `\n`-escaped one-liner form for exactly this reason.
	const parsed = dotenv.parse(raw);
	for (const v of stillMissing) {
		// `stillMissing` is computed by filtering on `!env[v]` *after* the
		// Keychain loop above has already made its writes, so every `v` here
		// is guaranteed `!env[v]` at this point by construction — re-checking
		// it was dead code, not a defense against a real interleaving.
		if (parsed[v]) env[v] = parsed[v];
	}
}

// `cmdCreds` (cli.ts) already validates the CLI-argument path before calling
// through to these, but this module is imported directly by tests and any
// future caller — the `CliCredentialVar` parameter type is a compile-time
// constraint only and does nothing against a caller that bypasses it (a
// plain JS caller, or a `string as CliCredentialVar` cast). Guard here too so
// an invalid var can't silently write/delete a Keychain entry regardless of
// caller.
function assertKnownCredentialVar(varName: CliCredentialVar): void {
	// No cast needed here (unlike cli.ts's ensureKnownCredentialVar, which
	// checks a plain `string`): `varName` is already typed `CliCredentialVar`,
	// the exact union `CLI_CREDENTIAL_VARS.includes` expects.
	if (!CLI_CREDENTIAL_VARS.includes(varName)) {
		throw new Error(
			`Unknown credential variable "${varName}". Supported: ${CLI_CREDENTIAL_VARS.join(", ")}`,
		);
	}
}

// Intentionally duplicated with cli.ts's cmdCreds PEM shape check, for the
// same reason assertKnownCredentialVar above is duplicated: cmdCreds is the
// CLI-layer fail-fast path (a clean usage message before anything touches
// the Keychain), this is the library-layer defense-in-depth backstop for a
// caller that imports setCredential directly and bypasses that layer
// entirely. Without it, such a caller can silently store a truncated PEM.
export async function setCredential(
	varName: CliCredentialVar,
	value: string,
	io: Pick<CliCredsIO, "writeKeychain"> = {},
): Promise<void> {
	assertKnownCredentialVar(varName);
	// `_PRIVATE_KEY` suffix, not membership in some separate "these are PEMs"
	// list — a future var added to CLI_CREDENTIAL_VARS that needs this same
	// shape check must be named with that suffix, or it silently skips
	// validation here and in cmdCreds's identical check (cli.ts).
	if (
		varName.endsWith("_PRIVATE_KEY") &&
		!looksLikeCompletePemOneLiner(value)
	) {
		throw new Error(
			`${varName} doesn't look like a complete PEM (expected the single-line \\n-escaped form).`,
		);
	}
	const writeKeychain = io.writeKeychain ?? defaultWriteKeychain;
	await writeKeychain(varName, value);
}

/** Names only — never values — of the known vars that have a Keychain entry. */
export type CredentialSource = "keychain" | "xdg" | "absent";

/** Which store actually satisfies each credential var — not just whether one
 * exists. `creds unset` only removes from the Keychain, so a var resolved
 * purely from the XDG fallback file needs to be visibly distinguishable from
 * one `unset` can actually clear; reporting both as an undifferentiated
 * "present" is what made the plain ✓/✗ listing misleading. */
export async function listCredentialSources(
	io: Pick<CliCredsIO, "readKeychain" | "readXdgFile"> = {},
): Promise<Record<CliCredentialVar, CredentialSource>> {
	const readKeychain = io.readKeychain ?? defaultReadKeychain;
	const readXdgFile = io.readXdgFile ?? defaultReadXdgFile;

	// Mirror resolveCliCredentials's own fallback order — read the XDG file
	// once, lazily, only if at least one var isn't in the Keychain. Vars
	// satisfied entirely by the Keychain never need it. Read failures degrade
	// to "nothing from this tier" rather than aborting the whole listing —
	// same trade-off as resolveCliCredentials.
	let xdgParsed: Record<string, string> | null = null;
	let xdgLoadAttempted = false;
	const loadXdgOnce = async (): Promise<Record<string, string>> => {
		if (!xdgLoadAttempted) {
			xdgLoadAttempted = true;
			try {
				const raw = await readXdgFile();
				xdgParsed = raw ? dotenv.parse(raw) : {};
			} catch (error) {
				process.stderr.write(
					`ai-review: XDG fallback file read failed: ${errorMessage(error)}\n`,
				);
				xdgParsed = {};
			}
		}
		return xdgParsed ?? {};
	};

	const sources = {} as Record<CliCredentialVar, CredentialSource>;
	for (const v of CLI_CREDENTIAL_VARS) {
		let value: string | null = null;
		try {
			value = await readKeychain(v);
		} catch (error) {
			// Same reasoning as the resolveCliCredentials loop above: an
			// injected readKeychain that throws for a reason other than
			// "item not found"/"Keychain unavailable" is worth a diagnostic —
			// otherwise a locked Keychain reports as "nothing stored" with no
			// indication `list` couldn't actually check.
			process.stderr.write(
				`ai-review: Keychain read failed for ${v}: ${errorMessage(error)}\n`,
			);
			value = null;
		}
		// `!== null` rather than a truthy check: a Keychain value that's
		// genuinely stored but happens to be an empty string (only reachable
		// via an injected reader — defaultReadKeychain folds "" to null) must
		// report "keychain", not silently fall through to "xdg"/"absent".
		if (value !== null) {
			sources[v] = "keychain";
			continue;
		}
		// Not in the Keychain doesn't mean not configured — resolveCliCredentials
		// falls through to the XDG file, so `list` must check the same place or
		// it reports ✗ for a var that actually resolves fine at CLI startup.
		const xdg = await loadXdgOnce();
		sources[v] = xdg[v] ? "xdg" : "absent";
	}
	return sources;
}

export async function listCredentials(
	io: Pick<CliCredsIO, "readKeychain" | "readXdgFile"> = {},
): Promise<CliCredentialVar[]> {
	const sources = await listCredentialSources(io);
	return CLI_CREDENTIAL_VARS.filter((v) => sources[v] !== "absent");
}

export async function unsetCredential(
	varName: CliCredentialVar,
	io: Pick<CliCredsIO, "deleteKeychain"> = {},
): Promise<void> {
	assertKnownCredentialVar(varName);
	const deleteKeychain = io.deleteKeychain ?? defaultDeleteKeychain;
	await deleteKeychain(varName);
}
