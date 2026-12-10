import { spawn, spawnSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LAUNCH_WRAPPER, RESUME_CLEANUP } from "./backend.js";

const which = (tool: string) => {
	const found = spawnSync("sh", ["-c", `command -v ${tool}`], {
		encoding: "utf8",
	});
	return found.status === 0 ? found.stdout.trim() : null;
};

const flock = which("flock");
const bash = which("bash");
const mv = which("mv");
const rm = which("rm");
const sleep = which("sleep");
const grep = which("grep");

const dirs: string[] = [];
afterEach(() => {
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function scratch() {
	const dir = mkdtempSync(join(tmpdir(), "wrapper-"));
	dirs.push(dir);
	const jobDir = join(dir, "job");
	mkdirSync(jobDir);
	return { dir, jobDir };
}

function toolbox(
	dir: string,
	tools: ("flock" | "timeout" | "node")[],
	options: { failingMv?: boolean; noGrep?: boolean } = {},
) {
	const bin = join(dir, "bin");
	mkdirSync(bin);
	if (options.failingMv)
		writeFileSync(join(bin, "mv"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
	else if (mv) symlinkSync(mv, join(bin, "mv"));
	if (rm) symlinkSync(rm, join(bin, "rm"));
	if (sleep) symlinkSync(sleep, join(bin, "sleep"));
	if (grep && !options.noGrep) symlinkSync(grep, join(bin, "grep"));
	if (tools.includes("flock") && flock) symlinkSync(flock, join(bin, "flock"));
	if (tools.includes("timeout")) {
		writeFileSync(
			join(bin, "timeout"),
			'#!/bin/sh\nprintf "%s\\n" "$@" > "$0.argv"\nshift 2\nexec "$@"\n',
			{ mode: 0o755 },
		);
	}
	if (tools.includes("node")) {
		writeFileSync(
			join(bin, "node"),
			'#!/bin/sh\necho ran >> "$2/ran"\nsleep "$STUB_SLEEP"\n',
			{ mode: 0o755 },
		);
	}
	return bin;
}

function launch(
	bin: string,
	jobDir: string,
	env: Record<string, string> = {},
	attempt?: string,
) {
	const child = spawn(
		bash ?? "bash",
		[
			"-c",
			LAUNCH_WRAPPER,
			"--",
			jobDir,
			"420",
			join(jobDir, "entry.mjs"),
			"/root",
			...(attempt === undefined ? [] : [attempt]),
		],
		{ env: { PATH: bin, STUB_SLEEP: "0.2", ...env }, stdio: "ignore" },
	);
	const exited = new Promise<number | null>((resolve) =>
		child.on("exit", resolve),
	);
	return { child, exited };
}

async function until(check: () => boolean, ms = 3000) {
	const deadline = Date.now() + ms;
	while (!check()) {
		if (Date.now() > deadline) throw new Error("timed out waiting");
		await new Promise((r) => setTimeout(r, 20));
	}
}

describe.skipIf(!flock || !bash)("launch wrapper under a real shell", () => {
	it("writes a numeric pid file by rename and runs the job under that pid", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);

		const { child, exited } = launch(bin, jobDir);
		expect(await exited).toBe(0);

		expect(readFileSync(join(jobDir, "pid"), "utf8")).toBe(`${child.pid}\n`);
		expect(existsSync(join(jobDir, "pid.tmp"))).toBe(false);
		expect(readFileSync(join(jobDir, "ran"), "utf8")).toBe("ran\n");
	});

	it("runs the job under timeout with the budget and a kill-after", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);

		const { exited } = launch(bin, jobDir);
		await exited;

		expect(readFileSync(join(bin, "timeout.argv"), "utf8").split("\n")).toEqual(
			[
				"--kill-after=30s",
				"420s",
				"node",
				join(jobDir, "entry.mjs"),
				jobDir,
				"/root",
				"",
			],
		);
	});

	it("clears the previous attempt's outputs under the lock but keeps the cancel marker", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		for (const name of [
			"status.json",
			"findings.json",
			"launch-error",
			"launch-error.old",
		])
			writeFileSync(join(jobDir, name), "stale");
		writeFileSync(join(jobDir, "pid"), "garbage");
		writeFileSync(join(jobDir, "cancelled"), "1");

		const { child, exited } = launch(bin, jobDir);
		await exited;

		expect(readdirSync(jobDir).sort()).toEqual(
			["cancelled", "launch.log", "lock", "pid"].sort(),
		);
		expect(readFileSync(join(jobDir, "pid"), "utf8")).toBe(`${child.pid}\n`);
	});

	it("a launch that loses the lock leaves the running job's files alone", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		const first = launch(bin, jobDir, { STUB_SLEEP: "1" });
		await until(() => existsSync(join(jobDir, "ran")));
		writeFileSync(join(jobDir, "status.json"), "live");

		const second = launch(bin, jobDir);
		await second.exited;

		expect(readFileSync(join(jobDir, "status.json"), "utf8")).toBe("live");
		await first.exited;
	});

	it("names the launch-error file after the attempt so a stale one is never mistaken for it", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["timeout", "node"]);
		writeFileSync(join(jobDir, "launch-error.older"), "stale");

		const { exited } = launch(bin, jobDir, {}, "a1");
		await exited;

		expect(readFileSync(join(jobDir, "launch-error.a1"), "utf8")).toBe(
			"flock is missing\n",
		);
		expect(readFileSync(join(jobDir, "launch-error.older"), "utf8")).toBe(
			"stale",
		);
	});

	it("a second launch under a held lock exits 0 without running the job again", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		const first = launch(bin, jobDir, { STUB_SLEEP: "1" });
		await until(() => existsSync(join(jobDir, "ran")));

		const second = launch(bin, jobDir);
		expect(await second.exited).toBe(0);
		expect(readFileSync(join(jobDir, "ran"), "utf8")).toBe("ran\n");
		expect(readFileSync(join(jobDir, "pid"), "utf8")).toBe(
			`${first.child.pid}\n`,
		);

		await first.exited;
		expect(readFileSync(join(jobDir, "ran"), "utf8")).toBe("ran\n");
	});

	it("a launch that arrives after the job finished leaves its outputs alone and does not rerun it", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		expect(await launch(bin, jobDir).exited).toBe(0);
		writeFileSync(join(jobDir, "status.json"), '{"state":"done"}');
		writeFileSync(join(jobDir, "findings.json"), "{}");

		expect(await launch(bin, jobDir).exited).toBe(0);

		expect(readFileSync(join(jobDir, "ran"), "utf8")).toBe("ran\n");
		expect(readFileSync(join(jobDir, "status.json"), "utf8")).toBe(
			'{"state":"done"}',
		);
		expect(existsSync(join(jobDir, "findings.json"))).toBe(true);
	});

	it.each([
		["no status", undefined],
		["a running status", '{"state":"running"}'],
	])("reruns a job that died with %s and clears the stale marker first", async (_name, status) => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		expect(await launch(bin, jobDir).exited).toBe(0);
		if (status !== undefined)
			writeFileSync(join(jobDir, "status.json"), status);

		expect(await launch(bin, jobDir).exited).toBe(0);

		expect(readFileSync(join(jobDir, "ran"), "utf8")).toBe("ran\nran\n");
	});

	it("does not mark a launch as run when the cancel marker stopped it", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		writeFileSync(join(jobDir, "cancelled"), "1");

		expect(await launch(bin, jobDir).exited).toBe(0);

		expect(existsSync(join(jobDir, "launched"))).toBe(false);
	});

	it("leaves launch-error and no pid when grep is missing", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"], { noGrep: true });

		expect(await launch(bin, jobDir).exited).toBe(127);

		expect(readFileSync(join(jobDir, "launch-error"), "utf8")).toBe(
			"grep is missing\n",
		);
		expect(existsSync(join(jobDir, "pid"))).toBe(false);
	});

	it("a cancel marker blocks the job but the pid file is already written", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"]);
		writeFileSync(join(jobDir, "cancelled"), "1");

		const { child, exited } = launch(bin, jobDir);

		expect(await exited).toBe(0);
		expect(existsSync(join(jobDir, "ran"))).toBe(false);
		expect(readFileSync(join(jobDir, "pid"), "utf8")).toBe(`${child.pid}\n`);
	});

	it.each([
		"flock",
		"timeout",
		"node",
	] as const)("leaves launch-error and no pid when %s is missing", async (missing) => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(
			dir,
			(["flock", "timeout", "node"] as const).filter((t) => t !== missing),
		);

		const { exited } = launch(bin, jobDir);

		expect(await exited).toBe(127);
		expect(readFileSync(join(jobDir, "launch-error"), "utf8")).toBe(
			`${missing} is missing\n`,
		);
		expect(existsSync(join(jobDir, "pid"))).toBe(false);
	});
});

describe.skipIf(!flock || !bash)("a pid file that cannot be written", () => {
	it("aborts with launch-error and never runs the job", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout", "node"], { failingMv: true });

		const { exited } = launch(bin, jobDir);

		expect(await exited).not.toBe(0);
		expect(readFileSync(join(jobDir, "launch-error"), "utf8")).toBe(
			"cannot write the pid file\n",
		);
		expect(existsSync(join(jobDir, "pid"))).toBe(false);
		expect(existsSync(join(jobDir, "ran"))).toBe(false);
	});
});

describe.skipIf(!flock || !bash)("job stderr", () => {
	it("goes to job.err and leaves launch.log for the wrapper's own output", async () => {
		const { dir, jobDir } = scratch();
		const bin = toolbox(dir, ["flock", "timeout"]);
		writeFileSync(join(bin, "node"), "#!/bin/sh\necho job-noise >&2\n", {
			mode: 0o755,
		});

		const { exited } = launch(bin, jobDir);
		expect(await exited).toBe(0);

		expect(readFileSync(join(jobDir, "job.err"), "utf8")).toBe("job-noise\n");
		expect(readFileSync(join(jobDir, "launch.log"), "utf8")).toBe("");
	});
});

describe.skipIf(!bash)("resume cleanup under a real shell", () => {
	const run = (root: string, cache: string) =>
		spawnSync(
			bash ?? "bash",
			[
				"-c",
				RESUME_CLEANUP,
				"--",
				cache,
				join(root, "locks"),
				join(root, "jobs"),
				join(root, "tmp"),
				join(root, "run"),
			],
			{ encoding: "utf8" },
		);

	function layout() {
		const { dir } = scratch();
		for (const name of ["locks", "jobs", "tmp", "run"])
			mkdirSync(join(dir, name));
		mkdirSync(join(dir, "jobs", "r1"));
		writeFileSync(join(dir, "jobs", "r1", "input.json"), "{}");
		writeFileSync(join(dir, "jobs", ".hidden"), "x");
		writeFileSync(join(dir, "tmp", ".dot"), "x");
		writeFileSync(join(dir, "run", "sock"), "x");
		writeFileSync(join(dir, "locks", "a.lock"), "x");
		return dir;
	}

	it("empties the jobs, tmp and run dirs including dotfiles and keeps the dirs", () => {
		const dir = layout();

		const result = run(dir, join(dir, "git", "7.git"));

		expect(result.status).toBe(0);
		for (const name of ["jobs", "tmp", "run", "locks"]) {
			expect(existsSync(join(dir, name))).toBe(true);
			expect(readdirSync(join(dir, name))).toEqual([]);
		}
	});

	it("removes a cache whose worktree prune fails and still succeeds", () => {
		const dir = layout();
		const notARepo = join(dir, "git", "7.git");
		mkdirSync(notARepo, { recursive: true });
		writeFileSync(join(notARepo, "junk"), "x");

		expect(run(dir, notARepo).status).toBe(0);
		expect(existsSync(notARepo)).toBe(false);
	});

	it.skipIf(process.getuid?.() === 0)(
		"clears a directory a job made read-only (skipped as root, which ignores permissions)",
		() => {
			const dir = layout();
			const locked = join(dir, "jobs", "r1", "locked");
			mkdirSync(locked);
			writeFileSync(join(locked, "file"), "x");
			chmodSync(locked, 0o555);

			const result = run(dir, join(dir, "git", "7.git"));

			expect(result.status).toBe(0);
			expect(readdirSync(join(dir, "jobs"))).toEqual([]);
		},
	);

	it.skipIf(process.getuid?.() === 0)(
		"clears a directory it cannot list (mode 000) instead of reading it as empty",
		() => {
			const dir = layout();
			chmodSync(join(dir, "jobs"), 0o000);

			const result = run(dir, join(dir, "git", "7.git"));

			expect(result.status).toBe(0);
			expect(readdirSync(join(dir, "jobs"))).toEqual([]);
		},
	);

	it("replaces a symlinked cleanup directory instead of emptying what it points at", () => {
		const dir = layout();
		const outside = join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep"), "x");
		rmSync(join(dir, "jobs"), { recursive: true });
		symlinkSync(outside, join(dir, "jobs"));

		const result = run(dir, join(dir, "git", "7.git"));

		expect(result.status).toBe(0);
		expect(readFileSync(join(outside, "keep"), "utf8")).toBe("x");
		expect(lstatSync(join(dir, "jobs")).isDirectory()).toBe(true);
		expect(readdirSync(join(dir, "jobs"))).toEqual([]);
	});

	it("removes a symlinked git cache without touching its target", () => {
		const dir = layout();
		const outside = join(dir, "outside");
		mkdirSync(outside);
		writeFileSync(join(outside, "keep"), "x");
		mkdirSync(join(dir, "git"));
		const cache = join(dir, "git", "7.git");
		symlinkSync(outside, cache);

		expect(run(dir, cache).status).toBe(0);

		expect(readFileSync(join(outside, "keep"), "utf8")).toBe("x");
		expect(existsSync(cache)).toBe(false);
	});

	it("keeps the stderr of the commands that failed once every fallback is exhausted", () => {
		const dir = layout();
		const bin = join(dir, "stubs");
		mkdirSync(bin);
		for (const tool of ["ls", "chmod"]) {
			const real = which(tool);
			if (real) symlinkSync(real, join(bin, tool));
		}
		writeFileSync(join(bin, "find"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
		writeFileSync(
			join(bin, "rm"),
			"#!/bin/sh\necho 'rm: stub cannot remove' >&2\nexit 1\n",
			{ mode: 0o755 },
		);

		const result = spawnSync(
			bash ?? "bash",
			[
				"-c",
				RESUME_CLEANUP,
				"--",
				join(dir, "git", "7.git"),
				join(dir, "locks"),
				join(dir, "jobs"),
				join(dir, "tmp"),
				join(dir, "run"),
			],
			{ encoding: "utf8", env: { PATH: bin } },
		);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("wipe");
		expect(result.stderr).toContain("rm: stub cannot remove");
	});

	it("replaces a cleanup root that is a regular file and removes a cache that is one", () => {
		const dir = layout();
		rmSync(join(dir, "tmp"), { recursive: true });
		writeFileSync(join(dir, "tmp"), "not a dir");
		mkdirSync(join(dir, "git"));
		const cache = join(dir, "git", "7.git");
		writeFileSync(cache, "not a dir");

		const result = run(dir, cache);

		expect(result.status).toBe(0);
		expect(lstatSync(join(dir, "tmp")).isDirectory()).toBe(true);
		expect(existsSync(cache)).toBe(false);
	});

	it("reports a regular-file cache it cannot remove", () => {
		const { dir } = scratch();
		mkdirSync(join(dir, "git"));
		const cache = join(dir, "git", "7.git");
		writeFileSync(cache, "x");
		const bin = join(dir, "stubs");
		mkdirSync(bin);
		writeFileSync(
			join(bin, "rm"),
			"#!/bin/sh\necho 'rm: stub denied' >&2\nexit 1\n",
			{ mode: 0o755 },
		);

		const result = spawnSync(
			bash ?? "bash",
			[
				"-c",
				RESUME_CLEANUP,
				"--",
				cache,
				join(dir, "locks"),
				join(dir, "jobs"),
				join(dir, "tmp"),
				join(dir, "run"),
			],
			{ encoding: "utf8", env: { PATH: bin } },
		);

		expect(result.status).toBe(1);
		expect(result.stderr).toContain("cache");
		expect(result.stderr).toContain("rm: stub denied");
	});

	it("succeeds on a root where none of the directories exist yet", () => {
		const { dir } = scratch();

		expect(run(dir, join(dir, "git", "7.git")).status).toBe(0);
	});
});
