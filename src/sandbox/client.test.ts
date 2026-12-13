import { Readable } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
	CommandOutputTooLargeError,
	createVercelSandboxClient,
	FileTooLargeError,
	ProcessListTooLargeError,
	parseProcessList,
	SessionEndedError,
	SessionNotReadyError,
} from "./client.js";
import { jobProcessAlive } from "./sbx-state.js";

const sdk = vi.hoisted(() => ({
	get: vi.fn(),
	getOrCreate: vi.fn(),
	fork: vi.fn(),
	create: vi.fn(),
}));

vi.mock("@vercel/sandbox", () => {
	class APIError extends Error {
		constructor(readonly response: { status: number }) {
			super("api error");
		}
	}
	return {
		APIError,
		Sandbox: {
			get: sdk.get,
			getOrCreate: sdk.getOrCreate,
			fork: sdk.fork,
			create: sdk.create,
		},
	};
});

const { APIError } = await import("@vercel/sandbox");

const REF = { sandbox: "rb-1", sessionId: "s1" };

function logs(lines: { stream: string; data: string }[]) {
	const state = { closed: false, consumed: 0 };
	const generator = (async function* () {
		for (const line of lines) {
			state.consumed += 1;
			yield line;
		}
	})();
	return Object.assign(generator, {
		close() {
			state.closed = true;
		},
		state,
	});
}

function finished(lines: { stream: string; data: string }[], exitCode = 0) {
	const output = logs(lines);
	return { cmdId: "c1", exitCode, logs: () => output, output };
}

function session(overrides: Record<string, unknown> = {}) {
	return {
		sessionId: "s1",
		status: "running",
		runCommand: vi.fn(),
		readFile: vi.fn(),
		writeFiles: vi.fn(),
		stop: vi.fn(),
		update: vi.fn(),
		extendTimeout: vi.fn(),
		...overrides,
	};
}

const sandboxOf = (current: ReturnType<typeof session>) => ({
	name: "rb-1",
	currentSession: () => current,
});

beforeEach(() => {
	sdk.get.mockReset();
	sdk.getOrCreate.mockReset();
	sdk.fork.mockReset();
	sdk.create.mockReset();
});

const T1 = "Mon Dec  7 22:38:37 2026";
const S1 = "Mon Dec 7 22:38:37 2026";
const T2 = "Tue Dec  8 01:02:03 2026";
const S2 = "Tue Dec 8 01:02:03 2026";

describe("parseProcessList", () => {
	it("reads pid, pgid and args", () => {
		expect(
			parseProcessList(`  12   12 ${T1} node /x/job.mjs /j\n 7 1 ${T2} bash`),
		).toEqual([
			{ pid: 12, pgid: 12, startedAt: S1, args: "node /x/job.mjs /j" },
			{ pid: 7, pgid: 1, startedAt: S2, args: "bash" },
		]);
	});

	it("reads the start time before the args, so truncated or empty args keep it", () => {
		expect(parseProcessList(`9 9 ${T1}\n10 9 ${T2} \n`)).toEqual([
			{ pid: 9, pgid: 9, startedAt: S1, args: "" },
			{ pid: 10, pgid: 9, startedAt: S2, args: "" },
		]);
	});

	it("is not fooled by a date inside the args", () => {
		const [parsed] = parseProcessList(`9 9 ${T1} echo ${T2} 2026`);

		expect(parsed).toMatchObject({ startedAt: S1, args: `echo ${T2} 2026` });
	});

	it("skips a row whose start time is missing or malformed", () => {
		expect(parseProcessList("1 1 init\n2 2 Xyz 99 99:99 99 x\n")).toEqual([]);
	});

	it("drops lines that are not a process row", () => {
		const parsed = parseProcessList(
			`garbage\n1 1 ${T1} init\n99999999999 1 ${T1} big\n`,
		);

		expect(parsed.map((p) => p.pid)).toEqual([1]);
	});

	it("keeps a long args line whole, so a job dir token past 1000 characters is still found", () => {
		const dir = "/vercel/sandbox/rb/jobs/r1";
		const parsed = parseProcessList(
			`7 7 ${T1} node ${"x ".repeat(2000)}${dir}\n`,
		);

		expect(jobProcessAlive(parsed, dir)).toBe(true);
	});

	it("rejects a listing with more rows than the cap instead of returning part of it", () => {
		const rows = (n: number) =>
			Array.from({ length: n }, (_, i) => `${i + 1} 1 ${T1} p`).join("\n");

		expect(parseProcessList(rows(5000))).toHaveLength(5000);
		expect(() => parseProcessList(rows(5001))).toThrow(
			ProcessListTooLargeError,
		);
	});

	it("counts rows it cannot parse against the cap too", () => {
		expect(() => parseProcessList("junk\n".repeat(5001))).toThrow(
			ProcessListTooLargeError,
		);
	});
});

describe("getOrCreate", () => {
	it("passes the name, persistence and resume to the SDK", async () => {
		sdk.getOrCreate.mockResolvedValue(sandboxOf(session()));

		const info = await createVercelSandboxClient().getOrCreate("rb-1", {
			timeoutMs: 5000,
			image: "img",
		});

		expect(sdk.getOrCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				name: "rb-1",
				persistent: true,
				resume: true,
				timeout: 5000,
				image: "img",
			}),
		);
		expect(info).toEqual({
			sandbox: "rb-1",
			sessionId: "s1",
			status: "running",
		});
	});

	it("waits while the session is pending and returns once it runs", async () => {
		sdk.getOrCreate.mockResolvedValue(
			sandboxOf(session({ status: "pending" })),
		);
		sdk.get
			.mockResolvedValueOnce(sandboxOf(session({ status: "pending" })))
			.mockResolvedValueOnce(sandboxOf(session()));
		const sleep = vi.fn(async () => {});

		const info = await createVercelSandboxClient({ sleep }).getOrCreate(
			"rb-1",
			{ timeoutMs: 1 },
		);

		expect(info.status).toBe("running");
		expect(sleep).toHaveBeenCalledTimes(2);
		expect(sdk.get).toHaveBeenCalledTimes(2);
		expect(sdk.get).toHaveBeenNthCalledWith(1, { name: "rb-1", resume: false });
		expect(sdk.get).toHaveBeenNthCalledWith(2, { name: "rb-1", resume: false });
	});

	it("gives up on a session that stays pending", async () => {
		sdk.getOrCreate.mockResolvedValue(
			sandboxOf(session({ status: "pending" })),
		);
		sdk.get.mockResolvedValue(sandboxOf(session({ status: "pending" })));
		let clock = 0;
		const slept: number[] = [];

		await expect(
			createVercelSandboxClient({
				sleep: async (ms) => {
					slept.push(ms);
					clock += ms;
				},
				now: () => clock,
				readyTimeoutMs: 1000,
			}).getOrCreate("rb-1", { timeoutMs: 1 }),
		).rejects.toBeInstanceOf(SessionNotReadyError);

		expect(clock).toBeGreaterThanOrEqual(1000);
		expect(slept.length).toBeGreaterThan(1);
		expect(sdk.get.mock.calls.length).toBeGreaterThan(1);
	});

	it("throws when the session ended instead of resuming", async () => {
		sdk.getOrCreate.mockResolvedValue(
			sandboxOf(session({ status: "stopped" })),
		);

		await expect(
			createVercelSandboxClient().getOrCreate("rb-1", { timeoutMs: 1 }),
		).rejects.toThrow("did not resume");
	});
});

describe("forkFrom", () => {
	it("forks the source's snapshot into a non-persistent sandbox with the given policy", async () => {
		sdk.fork.mockResolvedValue({
			name: "ub-r1",
			currentSession: () => session(),
		});

		const info = await createVercelSandboxClient().forkFrom("rb-1", "ub-r1", {
			timeoutMs: 5000,
			networkPolicy: "deny-all",
		});

		expect(info).toEqual({
			sandbox: "ub-r1",
			sessionId: "s1",
			status: "running",
		});
		expect(sdk.fork).toHaveBeenCalledWith({
			sourceSandbox: "rb-1",
			name: "ub-r1",
			persistent: false,
			timeout: 5000,
			networkPolicy: "deny-all",
			env: {},
			ports: [],
			tags: {},
			mounts: {},
			credentials: {},
		});
		expect(sdk.create).not.toHaveBeenCalled();
	});

	it("stops the new sandbox and rethrows the original error when it never becomes ready", async () => {
		const stop = vi.fn().mockResolvedValue(undefined);
		sdk.fork.mockResolvedValue({
			name: "ub-r1",
			stop,
			currentSession: () => session({ status: "pending" }),
		});

		await expect(
			createVercelSandboxClient({ readyTimeoutMs: 0 }).forkFrom(
				"rb-1",
				"ub-r1",
				{ timeoutMs: 5000, networkPolicy: "deny-all" },
			),
		).rejects.toBeInstanceOf(SessionNotReadyError);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it("does not let a failing stop mask the original error", async () => {
		sdk.fork.mockResolvedValue({
			name: "ub-r1",
			stop: vi.fn().mockRejectedValue(new Error("stop boom")),
			currentSession: () => session({ status: "pending" }),
		});

		await expect(
			createVercelSandboxClient({ readyTimeoutMs: 0 }).forkFrom(
				"rb-1",
				"ub-r1",
				{ timeoutMs: 5000, networkPolicy: "deny-all" },
			),
		).rejects.toBeInstanceOf(SessionNotReadyError);
	});

	it("creates a cold non-persistent sandbox from the image when the source does not exist", async () => {
		sdk.fork.mockRejectedValue(new APIError({ status: 404 } as never));
		sdk.create.mockResolvedValue({
			name: "ub-r1",
			currentSession: () => session(),
		});

		await createVercelSandboxClient().forkFrom("rb-1", "ub-r1", {
			timeoutMs: 5000,
			image: "img",
			networkPolicy: "deny-all",
		});

		expect(sdk.create).toHaveBeenCalledWith({
			name: "ub-r1",
			persistent: false,
			timeout: 5000,
			image: "img",
			networkPolicy: "deny-all",
		});
	});

	it("does not fall back to a cold sandbox on any other failure", async () => {
		sdk.fork.mockRejectedValue(new APIError({ status: 500 } as never));

		await expect(
			createVercelSandboxClient().forkFrom("rb-1", "ub-r1", {
				timeoutMs: 5000,
				networkPolicy: "deny-all",
			}),
		).rejects.toBeInstanceOf(APIError);
		expect(sdk.create).not.toHaveBeenCalled();
	});
});

describe("pinned calls", () => {
	const call = (client: ReturnType<typeof createVercelSandboxClient>) =>
		client.writeFiles(REF, []);

	it("never resumes the sandbox", async () => {
		const current = session();
		sdk.get.mockResolvedValue(sandboxOf(current));

		await call(createVercelSandboxClient());

		expect(sdk.get).toHaveBeenCalledWith({ name: "rb-1", resume: false });
		expect(current.writeFiles).toHaveBeenCalled();
	});

	it("throws SessionEndedError for another session id", async () => {
		sdk.get.mockResolvedValue(sandboxOf(session({ sessionId: "s2" })));

		await expect(call(createVercelSandboxClient())).rejects.toBeInstanceOf(
			SessionEndedError,
		);
	});

	it.each([
		"stopped",
		"failed",
		"aborted",
		"stopping",
		"snapshotting",
	])("throws SessionEndedError for a %s session", async (status) => {
		sdk.get.mockResolvedValue(sandboxOf(session({ status })));

		await expect(call(createVercelSandboxClient())).rejects.toBeInstanceOf(
			SessionEndedError,
		);
	});

	it("throws a retryable error for a pending session", async () => {
		sdk.get.mockResolvedValue(sandboxOf(session({ status: "pending" })));

		await expect(call(createVercelSandboxClient())).rejects.toBeInstanceOf(
			SessionNotReadyError,
		);
	});

	it("maps a 404 to SessionEndedError and rethrows other API errors", async () => {
		sdk.get.mockRejectedValueOnce(new APIError({ status: 404 } as never));
		await expect(call(createVercelSandboxClient())).rejects.toBeInstanceOf(
			SessionEndedError,
		);

		const failure = new APIError({ status: 500 } as never);
		sdk.get.mockRejectedValueOnce(failure);
		await expect(call(createVercelSandboxClient())).rejects.toBe(failure);
	});
});

describe("currentSession", () => {
	it("is null when the sandbox does not exist and rethrows other failures", async () => {
		sdk.get.mockRejectedValueOnce(new APIError({ status: 404 } as never));
		expect(await createVercelSandboxClient().currentSession("rb-1")).toBeNull();

		const failure = new APIError({ status: 503 } as never);
		sdk.get.mockRejectedValueOnce(failure);
		await expect(
			createVercelSandboxClient().currentSession("rb-1"),
		).rejects.toBe(failure);
	});

	it("reports a stopped session as ended without resuming it", async () => {
		sdk.get.mockResolvedValue(sandboxOf(session({ status: "stopped" })));

		expect(await createVercelSandboxClient().currentSession("rb-1")).toEqual({
			sandbox: "rb-1",
			sessionId: "s1",
			status: "ended",
		});
		expect(sdk.get).toHaveBeenCalledWith({ name: "rb-1", resume: false });
	});
});

describe("listCommands", () => {
	const listing = (output: ReturnType<typeof finished>) => {
		const current = session({
			runCommand: vi.fn().mockResolvedValue(output),
		});
		sdk.get.mockResolvedValue(sandboxOf(current));
		return createVercelSandboxClient().listCommands(REF);
	};

	it("parses a good listing", async () => {
		const processes = await listing(
			finished([
				{ stream: "stdout", data: `1 1 ${T1} init\n20 20 ${T2} ps -eo\n` },
			]),
		);

		expect(processes.map((p) => p.pid)).toEqual([1, 20]);
	});

	it("throws when ps exits non-zero", async () => {
		await expect(
			listing(finished([{ stream: "stderr", data: "boom" }], 1)),
		).rejects.toThrow("ps exited with 1");
	});

	it("throws when ps prints nothing", async () => {
		await expect(listing(finished([]))).rejects.toThrow("no processes");
	});

	it("throws when the listing is larger than the cap", async () => {
		await expect(
			listing(
				finished([{ stream: "stdout", data: `1 1 ${T1} x\n`.repeat(400_000) }]),
			),
		).rejects.toThrow("too large");
	});
});

describe("run", () => {
	it("starts a detached command without waiting for it or reading its output", async () => {
		const wait = vi.fn(() => new Promise(() => {}));
		const logs = vi.fn();
		const runCommand = vi.fn().mockResolvedValue({ cmdId: "c9", wait, logs });
		sdk.get.mockResolvedValue(sandboxOf(session({ runCommand })));

		const result = await createVercelSandboxClient().run(REF, {
			cmd: "setsid",
			args: ["bash"],
			detached: true,
		});

		expect(runCommand).toHaveBeenCalledWith({
			cmd: "setsid",
			args: ["bash"],
			detached: true,
		});
		expect(result).toEqual({
			commandId: "c9",
			exitCode: null,
			stdout: "",
			stderr: "",
		});
		expect(wait).not.toHaveBeenCalled();
		expect(logs).not.toHaveBeenCalled();
	});

	const runWith = (output: ReturnType<typeof finished>) => {
		sdk.get.mockResolvedValue(
			sandboxOf(session({ runCommand: vi.fn().mockResolvedValue(output) })),
		);
		return createVercelSandboxClient().run(REF, { cmd: "ls" });
	};

	it("throws instead of returning truncated output, and stops reading at the cap", async () => {
		const output = finished([
			{ stream: "stdout", data: "x".repeat(1_500_000) },
			{ stream: "stdout", data: "never read" },
		]);

		await expect(runWith(output)).rejects.toBeInstanceOf(
			CommandOutputTooLargeError,
		);

		expect(output.output.state.consumed).toBe(1);
		expect(output.output.state.closed).toBe(true);
	});

	it("counts bytes, not characters: multibyte text over the cap is rejected", async () => {
		const output = finished([
			{ stream: "stdout", data: "\u00e9".repeat(600_000) },
		]);

		await expect(runWith(output)).rejects.toBeInstanceOf(
			CommandOutputTooLargeError,
		);
	});

	it("counts both streams together against one cap", async () => {
		const output = finished([
			{ stream: "stdout", data: "a".repeat(600_000) },
			{ stream: "stderr", data: "b".repeat(600_000) },
		]);

		await expect(runWith(output)).rejects.toBeInstanceOf(
			CommandOutputTooLargeError,
		);
	});

	it("returns output that fits the cap exactly", async () => {
		const result = await runWith(
			finished([
				{ stream: "stdout", data: "a".repeat(500_000) },
				{ stream: "stderr", data: "b".repeat(500_000) },
			]),
		);

		expect(result.stdout).toHaveLength(500_000);
		expect(result.stderr).toHaveLength(500_000);
	});
});

describe("commandResult", () => {
	const lookup = (command: Record<string, unknown>) => {
		const getCommand = vi.fn().mockResolvedValue(command);
		sdk.get.mockResolvedValue(sandboxOf(session({ getCommand })));
		return {
			getCommand,
			result: createVercelSandboxClient().commandResult(REF, "c7"),
		};
	};

	it("reports a command that is still running without reading its output", async () => {
		const logs = vi.fn();
		const { getCommand, result } = lookup({ exitCode: null, logs });

		expect(await result).toEqual({ exitCode: null, stderr: "" });
		expect(getCommand).toHaveBeenCalledWith("c7");
		expect(logs).not.toHaveBeenCalled();
	});

	it("throws when the command's output is truncated, like run does", async () => {
		const big = finished(
			[{ stream: "stderr", data: "x".repeat(1_000_001) }],
			1,
		);

		const { result } = lookup({ exitCode: 1, logs: big.logs });

		await expect(result).rejects.toThrow(CommandOutputTooLargeError);
	});

	it("returns the exit code and stderr of a command that failed", async () => {
		const done = finished(
			[{ stream: "stderr", data: "setsid: not found" }],
			127,
		);

		const { result } = lookup({ exitCode: 127, logs: done.logs });

		expect(await result).toEqual({
			exitCode: 127,
			stderr: "setsid: not found",
		});
	});
});

describe("readFile", () => {
	function endless() {
		const produced = { chunks: 0 };
		const stream = Readable.from(
			(async function* () {
				for (;;) {
					produced.chunks++;
					yield Buffer.alloc(8, 1);
				}
			})(),
		);
		return { stream, produced };
	}

	it("rejects once the file passes the cap without reading it all", async () => {
		const { stream, produced } = endless();
		sdk.get.mockResolvedValue(
			sandboxOf(session({ readFile: vi.fn().mockResolvedValue(stream) })),
		);

		await expect(
			createVercelSandboxClient().readFile(REF, "/f", 20),
		).rejects.toBeInstanceOf(FileTooLargeError);

		expect(produced.chunks).toBeLessThan(10);
		expect(stream.destroyed).toBe(true);
	});

	it("returns the bytes of a file within the cap and null when absent", async () => {
		const read = vi
			.fn()
			.mockResolvedValueOnce(Readable.from([Buffer.from("abc")]))
			.mockResolvedValueOnce(null);
		sdk.get.mockResolvedValue(sandboxOf(session({ readFile: read })));
		const client = createVercelSandboxClient();

		expect(
			new TextDecoder().decode(
				(await client.readFile(REF, "/f", 10)) ?? undefined,
			),
		).toBe("abc");
		expect(await client.readFile(REF, "/f", 10)).toBeNull();
	});
});

describe("remove", () => {
	it("deletes the sandbox with its orphan snapshots", async () => {
		const del = vi.fn().mockResolvedValue(undefined);
		sdk.get.mockResolvedValue({ name: "rb-1", delete: del });

		await createVercelSandboxClient().remove("rb-1");

		expect(sdk.get).toHaveBeenCalledWith({ name: "rb-1", resume: false });
		expect(del).toHaveBeenCalledWith({ deleteOrphanSnapshots: true });
	});

	it("counts a sandbox that is already gone as removed", async () => {
		sdk.get.mockRejectedValue(new APIError({ status: 404 } as never));

		await expect(
			createVercelSandboxClient().remove("rb-1"),
		).resolves.toBeUndefined();
	});

	it("surfaces other errors", async () => {
		sdk.get.mockRejectedValue(new Error("boom"));

		await expect(createVercelSandboxClient().remove("rb-1")).rejects.toThrow(
			"boom",
		);
	});
});
