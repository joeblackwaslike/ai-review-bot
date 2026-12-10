import { readdirSync, statSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { basename, join } from "node:path";

const BUNDLE_NAME = /^job-[0-9a-f]{12}\.mjs$/;

type Env = Record<string, string | undefined>;

const warned = new Set<string>();
function warnOnce(message: string) {
	if (warned.has(message)) return;
	warned.add(message);
	console.warn(message);
}

function discover(dir: string): string | undefined {
	if (!statSync(dir, { throwIfNoEntry: false })?.isDirectory())
		return undefined;
	const found = readdirSync(dir).filter((n) => BUNDLE_NAME.test(n));
	if (found.length > 1) {
		warnOnce(`sandbox path off: ${found.length} job bundles in ${dir}`);
		return undefined;
	}
	return found[0] ? join(dir, found[0]) : undefined;
}

/** The bundle named by `JOB_BUNDLE_PATH`, else the single `job-<hash>.mjs` in `buildDir` (what `bundle:job` writes at deploy). Where it goes in the sandbox and how to read it. Null, with a one-time warning saying why, when it is unset, misnamed or missing, which keeps the sandbox path off. */
export function jobBundle(
	root: string,
	env: Env = process.env,
	buildDir: string = join(process.cwd(), "dist"),
): { entry: string; bundle: { content(): Promise<Uint8Array> } } | null {
	const path = env.JOB_BUNDLE_PATH?.trim() || discover(buildDir);
	if (!path) {
		warnOnce(
			"sandbox path off: no job bundle (JOB_BUNDLE_PATH unset, none in the build dir)",
		);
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
