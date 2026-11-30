import { execFileSync } from "node:child_process";
import {
	chmod,
	mkdir,
	mkdtemp,
	readFile,
	rm,
	writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inspect } from "node:util";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GitError, runGit } from "./git.js";

let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "git-test-"));
	env = {
		HOME: dir,
		PATH: process.env.PATH ?? "/usr/bin:/bin",
		GIT_CONFIG_NOSYSTEM: "1",
		GIT_CONFIG_GLOBAL: "/dev/null",
	};
});

afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

function isGone(pid: number): boolean {
	try {
		process.kill(pid, 0);
	} catch {
		return true;
	}
	try {
		const state = execFileSync("ps", ["-o", "stat=", "-p", String(pid)], {
			encoding: "utf8",
		}).trim();
		return state === "" || state.startsWith("Z");
	} catch {
		return true;
	}
}

async function expectGone(pid: number): Promise<void> {
	const deadline = Date.now() + 2_000;
	while (!isGone(pid) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 25));
	}
	expect(isGone(pid)).toBe(true);
}

async function shim(script: string): Promise<Record<string, string>> {
	const shimDir = join(dir, "shim");
	await mkdir(shimDir, { recursive: true });
	const path = join(shimDir, "git");
	await writeFile(path, `#!/bin/sh\n${script}\n`);
	await chmod(path, 0o755);
	return { ...env, PATH: `${shimDir}:${env.PATH}` };
}

async function failure(
	args: string[],
	opts: Parameters<typeof runGit>[1],
): Promise<GitError> {
	const err = await runGit(args, opts).then(
		() => null,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(GitError);
	return err as GitError;
}

describe("runGit", () => {
	it("kills a hung git at timeoutMs and rejects with a timed-out GitError", async () => {
		const pidFile = join(dir, "pid");
		const slow = await shim(`echo $$ > '${pidFile}'\nexec sleep 30`);
		const started = Date.now();
		const err = await failure(["status"], { env: slow, timeoutMs: 1500 });
		expect(Date.now() - started).toBeLessThan(5_000);
		expect(err.message).toMatch(/timed out after 1500ms/);
		expect(err.signal).toBe("SIGKILL");
		const pid = Number((await readFile(pidFile, "utf8")).trim());
		await expectGone(pid);
	});

	it("kills the whole process group on timeout, including helper children", async () => {
		const childPidFile = join(dir, "child.pid");
		const slow = await shim(
			`sleep 30 &\necho $! > '${childPidFile}'\nsleep 30`,
		);
		const err = await failure(["status"], { env: slow, timeoutMs: 1500 });
		expect(err.message).toMatch(/timed out/);
		const pid = Number((await readFile(childPidFile, "utf8")).trim());
		await expectGone(pid);
	});

	it("redacts credentials in the message and the stored argv", async () => {
		const err = await failure(
			["clone", "https://user:s3cret@example.invalid/x.git", join(dir, "o")],
			{ env },
		);
		expect(err.message).not.toContain("s3cret");
		expect(err.message).toContain("https://***@example.invalid/x.git");
		expect(err.args.join(" ")).not.toContain("s3cret");
		expect(err.stderr).not.toContain("s3cret");
	});

	it("redacts credentials echoed in stderr", async () => {
		const noisy = await shim(
			`echo "fatal: unable to access 'https://tok:en@host/r.git/'" >&2\nexit 128`,
		);
		const err = await failure(["fetch"], { env: noisy });
		expect(err.message).not.toContain("tok:en");
		expect(err.message).toContain("://***@host");
	});

	it("truncates the message stderr to 4096 chars but keeps the full stderr field", async () => {
		const loud = await shim(
			`printf BEGIN- >&2; head -c 10000 /dev/zero | tr '\\0' 'x' >&2\nexit 1`,
		);
		const err = await failure(["fetch"], { env: loud });
		expect(err.stderr.length).toBe(10_006);
		const shown = err.message.slice(err.message.indexOf("): ") + 3);
		expect(shown.startsWith("BEGIN-xxx")).toBe(true);
		expect(shown.length).toBe(4096);
		expect(err.exitCode).toBe(1);
	});

	it("keeps err.code and the original error as cause", async () => {
		const err = await failure(["status"], {
			env: { ...env, PATH: join(dir, "nowhere") },
		});
		expect(err.code).toBe("ENOENT");
		expect(err.cause).toBeInstanceOf(Error);
		expect((err.cause as Error).message).toMatch(/ENOENT/);
	});

	it("does not crash when git exits before reading stdin", async () => {
		const quick = await shim("exit 3");
		const err = await failure(["hash-object", "--stdin"], {
			env: quick,
			input: Buffer.alloc(8 * 1024 * 1024, 1),
		});
		expect(err.exitCode).toBe(3);
	});

	it("leaks no credential through stderr, details, cause, JSON or inspect", async () => {
		const err = await failure(
			["clone", "https://user:tok@127.0.0.1:1/x.git", join(dir, "o")],
			{ env },
		);
		for (const dump of [JSON.stringify(err), inspect(err, { depth: 10 })]) {
			expect(dump).not.toContain("tok");
			expect(dump).not.toContain("user:");
		}
		expect(err.stderr).not.toContain("tok@");
		expect(err.cause).toBeInstanceOf(Error);
		expect(Object.keys(err.cause as object)).not.toContain("cmd");
	});

	it("caps stdout and stderr independently", async () => {
		const both = await shim(
			`head -c 60 /dev/zero | tr '\\0' 'x'; head -c 60 /dev/zero | tr '\\0' 'y' >&2`,
		);
		const { stdout } = await runGit(["status"], { env: both, maxBuffer: 100 });
		expect(stdout.length).toBe(60);
		const noisy = await shim(`head -c 150 /dev/zero | tr '\\0' 'y' >&2`);
		const err = await failure(["status"], { env: noisy, maxBuffer: 100 });
		expect(err.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
		expect(err.message).not.toMatch(/timed out/);
	});

	it("does not call a maxBuffer kill a timeout", async () => {
		const loud = await shim(`head -c 5000 /dev/zero | tr '\\0' 'x'`);
		const err = await failure(["status"], { env: loud, maxBuffer: 100 });
		expect(err.message).not.toMatch(/timed out/);
	});
});
