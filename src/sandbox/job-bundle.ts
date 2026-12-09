import { statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename } from "node:path";

const BUNDLE_NAME = /^job-[0-9a-f]{12}\.mjs$/;

type Env = Record<string, string | undefined>;

const warned = new Set<string>();
function warnOnce(message: string) {
	if (warned.has(message)) return;
	warned.add(message);
	console.warn(message);
}

/** The bundle named by `JOB_BUNDLE_PATH` (`job-<hash>.mjs`), where it goes in the sandbox and how to read it. Null, with a one-time warning saying why, when it is unset, misnamed or missing, which keeps the sandbox path off. */
export function jobBundle(
	root: string,
	env: Env = process.env,
): { entry: string; bundle: { content(): Promise<Uint8Array> } } | null {
	const path = env.JOB_BUNDLE_PATH?.trim();
	if (!path) {
		warnOnce("sandbox path off: JOB_BUNDLE_PATH is not set");
		return null;
	}
	const name = basename(path);
	if (!BUNDLE_NAME.test(name)) {
		warnOnce(`sandbox path off: ${name} is not a job-<hash>.mjs bundle name`);
		return null;
	}
	if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
		warnOnce(`sandbox path off: the job bundle ${name} does not exist`);
		return null;
	}
	return {
		entry: `${root}/bin/${name}`,
		bundle: { content: async () => new Uint8Array(await readFile(path)) },
	};
}
