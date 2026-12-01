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
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runTool, ToolError } from "./run-tool.js";

let dir: string;
let env: Record<string, string>;

beforeEach(async () => {
	dir = await mkdtemp(join(tmpdir(), "run-tool-test-"));
	env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin" };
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
	});

	it("kills the whole process group on timeout, including children", async () => {
		const pidFile = join(dir, "child.pid");
		const tool = await script(`sleep 30 &\necho $! > '${pidFile}'\nsleep 30`);
		const err = await failure(runTool(tool, [], { env, timeoutMs: 1000 }));
		expect(err.message).toMatch(/timed out/);
		expect(err.signal).toBe("SIGKILL");
		const pid = Number((await readFile(pidFile, "utf8")).trim());
		await expectGone(pid);
	});

	it("rejects and kills the child when output exceeds maxBuffer", async () => {
		const tool = await script("yes | head -c 100000; sleep 30");
		const err = await failure(runTool(tool, [], { env, maxBuffer: 1000 }));
		expect(err.message).toMatch(/maxBuffer/);
	});

	it("rejects with a ToolError when the binary does not exist", async () => {
		const err = await failure(runTool(join(dir, "missing-tool"), [], { env }));
		expect(err.exitCode).toBeNull();
		expect(err.code).toBe("ENOENT");
	});
});
