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
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runTool, ToolError } from "./run-tool.js";

vi.setConfig({ testTimeout: 30_000 });

const recordedPids: number[] = [];
let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "run-tool-test-"));
	env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
});

afterEach(async () => {
	for (const pid of recordedPids.splice(0)) {
		try {
			process.kill(pid, "SIGKILL");
		} catch {}
	}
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
	const deadline = Date.now() + 10_000;
	while (!isGone(pid) && Date.now() < deadline) {
		await new Promise((r) => setTimeout(r, 25));
	}
	expect(isGone(pid)).toBe(true);
}

async function script(body: string): Promise<string> {
	const shimDir = join(dir, "shim");
	await mkdir(shimDir, { recursive: true });
	const path = join(shimDir, "tool");
	await writeFile(path, `#!/bin/sh\n${body}\n`);
	await chmod(path, 0o755);
	return path;
}

async function failure(p: Promise<unknown>): Promise<ToolError> {
	const err = await p.then(
		() => null,
		(e: unknown) => e,
	);
	expect(err).toBeInstanceOf(ToolError);
	return err as ToolError;
}

describe("runTool", () => {
	it("returns stdout and stderr as strings on exit 0", async () => {
		const tool = await script("echo out; echo err >&2");
		const result = await runTool(tool, [], { env });
		expect(result).toEqual({ stdout: "out\n", stderr: "err\n" });
	});

	it("passes argv without a shell and honors cwd", async () => {
		const tool = await script('pwd; printf "%s|" "$@"');
		const { stdout } = await runTool(tool, ["a b", "$HOME", ";x"], {
			cwd: dir,
			env,
		});
		expect(stdout).toContain("a b|$HOME|;x|");
	});

	it("rejects with exit code and a redacted stderr tail on nonzero exit", async () => {
		const tool = await script(
			"echo 'fatal: https://user:s3cret@example.invalid/x.git' >&2; exit 3",
		);
		const err = await failure(runTool(tool, [], { env }));
		expect(err.exitCode).toBe(3);
		expect(err.stderr).toContain("https://***@example.invalid/x.git");
		expect(err.stderr).not.toContain("s3cret");
		expect(err.message).not.toContain("s3cret");
	});

	it("redacts credentials in argv shown in the message", async () => {
		const tool = await script("exit 1");
		const err = await failure(
			runTool(tool, ["https://user:s3cret@example.invalid/x"], { env }),
		);
		expect(err.message).not.toContain("s3cret");
		expect(err.args.join(" ")).not.toContain("s3cret");
	});

	it("keeps only the tail of very long stderr", async () => {
		const tool = await script(
			'i=0; while [ $i -lt 3000 ]; do echo "line-$i-padding-padding" >&2; i=$((i+1)); done; exit 1',
		);
		const err = await failure(runTool(tool, [], { env }));
		expect(err.stderr).toContain("line-2999");
		expect(err.stderr).not.toContain("line-0-");
		expect(err.stderr.length).toBeLessThanOrEqual(4096);
	});

	async function recordedPid(pidFile: string): Promise<number> {
		const deadline = Date.now() + 10_000;
		for (;;) {
			try {
				const pid = Number((await readFile(pidFile, "utf8")).trim());
				if (Number.isInteger(pid) && pid > 0) {
					recordedPids.push(pid);
					return pid;
				}
			} catch {}
			if (Date.now() > deadline) throw new Error("pid file never appeared");
			await new Promise((r) => setTimeout(r, 25));
		}
	}

	it("kills the whole process group on timeout, including children", async () => {
		const pidFile = join(dir, "child.pid");
		const tool = await script(`sleep 30 &\necho $! > '${pidFile}'\nsleep 30`);
		const pending = failure(runTool(tool, [], { env, timeoutMs: 1500 }));
		const pid = await recordedPid(pidFile);
		const err = await pending;
		expect(err.message).toMatch(/timed out/);
		expect(err.details.timedOutMs).toBe(1500);
		expect(err.signal).toBe("SIGKILL");
		await expectGone(pid);
	});

	it("rejects and kills the child when output exceeds maxBuffer", async () => {
		const pidFile = join(dir, "overflow.pid");
		const tool = await script(
			`sleep 30 &\necho $! > '${pidFile}'\nyes | head -c 100000; sleep 30`,
		);
		const err = await failure(runTool(tool, [], { env, maxBuffer: 1000 }));
		expect(err.message).toMatch(/maxBuffer/);
		expect(err.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
		await expectGone(await recordedPid(pidFile));
	});

	it("counts stdout and stderr against one maxBuffer", async () => {
		const tool = await script(
			'head -c 600 /dev/zero | tr "\\0" a; head -c 600 /dev/zero | tr "\\0" b >&2',
		);
		const err = await failure(runTool(tool, [], { env, maxBuffer: 1000 }));
		expect(err.code).toBe("ERR_CHILD_PROCESS_STDIO_MAXBUFFER");
	});

	it("names the signal in the message and leaves code null for a nonzero exit", async () => {
		const killed = await failure(
			runTool(await script("kill -9 $$"), [], { env }),
		);
		expect(killed.message).toMatch(/signal SIGKILL/);
		expect(killed.exitCode).toBeNull();
		expect(killed.signal).toBe("SIGKILL");
		const exited = await failure(runTool(await script("exit 3"), [], { env }));
		expect(exited.exitCode).toBe(3);
		expect(exited.code).toBeNull();
		expect(exited.message).toMatch(/exit 3/);
	});

	it("runs with exactly the given env and never inherits process.env", async () => {
		process.env.RUN_TOOL_LEAK_SENTINEL = "leaked";
		try {
			const { stdout } = await runTool(await script("env"), [], { env });
			expect(stdout).not.toContain("RUN_TOOL_LEAK_SENTINEL");
			expect(stdout).toContain(`HOME=${dir}`);
		} finally {
			delete process.env.RUN_TOOL_LEAK_SENTINEL;
		}
	});

	function failKillWith(code: string) {
		const real = process.kill.bind(process);
		return vi.spyOn(process, "kill").mockImplementation(((
			pid: number,
			signal?: string | number,
		) => {
			if (pid < 0 && signal === "SIGKILL") {
				throw Object.assign(new Error(`kill ${code}`), { code });
			}
			return real(pid, signal);
		}) as typeof process.kill);
	}

	it("ignores ESRCH from the group kill", async () => {
		const spy = failKillWith("ESRCH");
		try {
			const tool = await script("sleep 1");
			const err = await failure(runTool(tool, [], { env, timeoutMs: 200 }));
			expect(err.message).toMatch(/timed out/);
			expect(err.stderr).not.toMatch(/kill/);
		} finally {
			spy.mockRestore();
		}
	});

	it("surfaces an EPERM from the group kill of a live child in the error", async () => {
		const spy = failKillWith("EPERM");
		try {
			const tool = await script("sleep 1");
			const err = await failure(runTool(tool, [], { env, timeoutMs: 200 }));
			expect(err.message).toMatch(/timed out/);
			expect(err.stderr).toMatch(/group kill failed: .*EPERM|kill EPERM/);
		} finally {
			spy.mockRestore();
		}
	});

	it("does not report an EPERM raised after the child already exited", async () => {
		const spy = failKillWith("EPERM");
		try {
			const { stdout } = await runTool(await script("echo ok"), [], { env });
			expect(stdout).toBe("ok\n");
		} finally {
			spy.mockRestore();
		}
	});

	it("rejects with a ToolError when the binary does not exist", async () => {
		const err = await failure(runTool(join(dir, "missing-tool"), [], { env }));
		expect(err.exitCode).toBeNull();
		expect(err.code).toBe("ENOENT");
	});
});
