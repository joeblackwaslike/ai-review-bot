import { createHash } from "node:crypto";
import {
	type CommandOutcome,
	type CommandSpec,
	type CreateOptions,
	FileTooLargeError,
	type NetworkPolicy,
	type ProcessInfo,
	type SandboxClient,
	SessionEndedError,
	type SessionInfo,
	SessionNotReadyError,
	type SessionRef,
} from "./client.js";

interface FakeProcess extends ProcessInfo {
	ignoresTerm?: boolean;
	immortal?: boolean;
	sessionId: string;
}

interface FakeSandbox {
	sessions: { id: string; running: boolean }[];
	files: Map<string, Uint8Array>;
	processes: FakeProcess[];
	pendingFiles: [string, Uint8Array][];
	deferredLaunches: { args: string[]; sessionId: string }[];
	nextPid: number;
}

export type KillBehavior = "normal" | "ignoreTerm" | "immortal";
export type LaunchMode = "normal" | "errorFile" | "silentFailure";

export interface FakeSandboxClient extends SandboxClient {
	sessionsCreated(name: string): number;
	/** The image the sandbox was created from; undefined when it was created without one or does not exist. */
	imageOf(name: string): string | undefined;
	/** Every sandbox name `remove` was called with, in order. */
	removals(): string[];
	stopCalls(): string[];
	/** Every `forkFrom` call, in order. */
	forks(): { source: string; name: string }[];
	/** The platform ends the session (timeout or crash) without the orchestrator asking. */
	endSession(name: string): void;
	killProcessesMatching(name: string, token: string): void;
	putFile(name: string, path: string, content: string): void;
	getFile(name: string, path: string): string | null;
	hasFile(name: string, path: string): boolean;
	liveProcesses(name: string): ProcessInfo[];
	commandLog(): CommandSpec[];
	failListCommands(error: Error | null): void;
	/** `setsid` is missing or fails: a detached launch starts nothing and its command ends with this exit code and stderr. */
	failLaunch(exitCode: number, stderr: string): void;
	/** Hides the job processes from the next `listings` listCommands calls, as a launch not yet visible would. */
	hideProcesses(listings: number): void;
	/** A launched job's pid file becomes visible only after the next file read. */
	delayPidFile(delay: boolean): void;
	/** A detached launch does nothing until `runDeferredLaunches`. */
	deferLaunches(defer: boolean): void;
	runDeferredLaunches(name: string): void;
	setKillBehavior(behavior: KillBehavior): void;
	setLaunchMode(mode: LaunchMode, launchLog?: string): void;
	/** `empty` makes `ps` print nothing, which the real client reports as an error. */
	setPsOutput(output: "normal" | "empty"): void;
	/** Adds a process; `startedAt` defaults to a fresh start time. */
	addProcess(
		name: string,
		process: Omit<ProcessInfo, "startedAt"> & {
			startedAt?: string;
			ignoresTerm?: boolean;
			immortal?: boolean;
		},
	): void;
	/** The pid number is reused: any process holding it is gone and an unrelated one (new start time, `args` default "sleep 1", `pgid` default the pid) holds it now. */
	reusePid(
		name: string,
		pid: number,
		options?: { pgid?: number; args?: string },
	): void;
	failCommand(cmd: string, exitCode: number, stderr?: string): void;
	/** A getOrCreate that hangs forever, to exercise timeouts. */
	hangStop(hang: boolean): void;
	/** A sandbox's current session reports itself as another id (a platform wake). */
	wakeSession(name: string): SessionInfo;
	/** `currentSession` reports the session as pending for the next `polls` calls, and pinned calls refuse it meanwhile. */
	holdPending(name: string, polls: number): void;
	/** The network policy the sandbox holds: the one it was created with, then each applied update. Undefined for a sandbox created without one. */
	policyOf(name: string): NetworkPolicy | undefined;
	/** How many times `update` was called, failed calls included. */
	updateCount(): number;
	/** The next `times` `update` calls throw this error; null clears it. */
	failUpdate(error: Error | null, times?: number): void;
}

const enc = new TextEncoder();
const bytesOf = (content: string | Uint8Array) =>
	typeof content === "string" ? enc.encode(content) : new Uint8Array(content);

/** In-memory SandboxClient. Files outlive a session the way a snapshot does,
 * processes do not, and a detached launch behaves like the real wrapper script:
 * it exits at once if the job directory already has a live process, writes the
 * pid file, then exits if a `cancelled` marker exists, and otherwise keeps a
 * process running. Calls on a missing sandbox or an ended session throw
 * SessionEndedError, as the pinned real client does. */
export function createFakeSandboxClient(): FakeSandboxClient {
	const sandboxes = new Map<string, FakeSandbox>();
	const stops: string[] = [];
	const images = new Map<string, string>();
	const removed: string[] = [];
	const forks: { source: string; name: string }[] = [];
	const log: CommandSpec[] = [];
	const failures = new Map<string, { exitCode: number; stderr: string }>();
	let listFailure: Error | null = null;
	let delayPid = false;
	let deferLaunch = false;
	let killBehavior: KillBehavior = "normal";
	let launchMode: LaunchMode = "normal";
	let launchLog = "bash: boom";
	let launchTextSet = false;
	let psOutput: "normal" | "empty" = "normal";
	let hangingStop = false;
	let launchFailure: { exitCode: number; stderr: string } | null = null;
	let hidden = 0;
	const policies = new Map<string, NetworkPolicy>();
	let updates = 0;
	let updateFailure: Error | null = null;
	let updateFailures = 0;
	const creationPolicies = new Map<string, NetworkPolicy>();
	const commandResults = new Map<
		string,
		{ exitCode: number | null; stderr: string }
	>();
	const pending = new Map<string, number>();

	const current = (sandbox: FakeSandbox) =>
		sandbox.sessions[sandbox.sessions.length - 1];

	function newSession(name: string, sandbox: FakeSandbox): SessionInfo {
		const id = `${name}-s${sandbox.sessions.length + 1}`;
		sandbox.sessions.push({ id, running: true });
		return { sandbox: name, sessionId: id, status: "running" };
	}

	function pinned(ref: SessionRef): FakeSandbox {
		const sandbox = sandboxes.get(ref.sandbox);
		const session = sandbox && current(sandbox);
		if (
			!sandbox ||
			!session ||
			session.id !== ref.sessionId ||
			!session.running
		)
			throw new SessionEndedError(ref);
		if ((pending.get(ref.sandbox) ?? 0) > 0)
			throw new SessionNotReadyError(ref);
		return sandbox;
	}

	function endCurrent(sandbox: FakeSandbox) {
		const session = current(sandbox);
		if (session) session.running = false;
		sandbox.processes = sandbox.processes.filter(
			(process) => process.sessionId !== session?.id,
		);
	}

	function flushPending(sandbox: FakeSandbox) {
		for (const [path, content] of sandbox.pendingFiles)
			sandbox.files.set(path, content);
		sandbox.pendingFiles = [];
	}

	function execLaunch(
		sandbox: FakeSandbox,
		args: string[],
		onlySession?: string,
	) {
		const [jobDir = "", budget = "", entry = "", , attempt = ""] = args.slice(
			args.indexOf("--") + 1,
		);
		const session = current(sandbox);
		if (!session) return;
		if (
			onlySession !== undefined &&
			(session.id !== onlySession || !session.running)
		)
			return;
		if (launchMode === "errorFile") {
			sandbox.files.set(
				`${jobDir}/launch-error.${attempt}`,
				enc.encode(launchTextSet ? launchLog : "flock is missing"),
			);
			return;
		}
		if (launchMode === "silentFailure") {
			sandbox.files.set(`${jobDir}/launch.log`, enc.encode(launchLog));
			return;
		}
		const held = sandbox.processes.some((process) =>
			process.args.split(" ").includes(jobDir),
		);
		if (held) return;
		for (const name of ["status.json", "findings.json", "pid", "pid.tmp"])
			sandbox.files.delete(`${jobDir}/${name}`);
		for (const path of [...sandbox.files.keys()])
			if (path.startsWith(`${jobDir}/launch-error`)) sandbox.files.delete(path);
		const pid = sandbox.nextPid++;
		sandbox.processes.push({
			pid,
			pgid: pid,
			startedAt: nextStart(),
			sessionId: session.id,
			args: `timeout --kill-after=30s ${budget}s node ${entry} ${jobDir}`,
		});
		const pidFile: [string, Uint8Array] = [
			`${jobDir}/pid`,
			enc.encode(`${pid}\n`),
		];
		if (delayPid) sandbox.pendingFiles.push(pidFile);
		else sandbox.files.set(...pidFile);
		if (sandbox.files.has(`${jobDir}/cancelled`))
			sandbox.processes = sandbox.processes.filter((p) => p.pid !== pid);
	}

	let commandCounter = 0;
	let startCounter = 0;
	const nextStart = () => `T${++startCounter}`;
	const infoOf = ({
		pid,
		pgid,
		startedAt,
		args,
	}: FakeProcess): ProcessInfo => ({
		pid,
		pgid,
		startedAt,
		args,
	});

	function launch(sandbox: FakeSandbox, args: string[]): CommandOutcome {
		const commandId = `cmd-${++commandCounter}`;
		if (launchFailure) {
			commandResults.set(commandId, launchFailure);
			return { commandId, exitCode: null, stdout: "", stderr: "" };
		}
		if (deferLaunch)
			sandbox.deferredLaunches.push({
				args,
				sessionId: current(sandbox)?.id ?? "",
			});
		else execLaunch(sandbox, args);
		return {
			commandId,
			exitCode: null,
			stdout: "",
			stderr: "",
		};
	}

	function runPlain(
		sandbox: FakeSandbox,
		command: CommandSpec,
	): CommandOutcome {
		const args = command.args ?? [];
		const done = (
			exitCode: number,
			stdout = "",
			stderr = "",
		): CommandOutcome => {
			const commandId = `cmd-${++commandCounter}`;
			commandResults.set(commandId, { exitCode, stderr });
			return { commandId, exitCode, stdout, stderr };
		};
		const injected = failures.get(command.cmd);
		if (injected) return done(injected.exitCode, "", injected.stderr);
		if (command.cmd === "kill") {
			const signal = args[0];
			const raw = args[args.length - 1] ?? "";
			const byGroup = raw.startsWith("-");
			const target = Math.abs(Number(raw));
			const survives = (process: FakeProcess) =>
				killBehavior === "immortal" ||
				process.immortal === true ||
				((killBehavior === "ignoreTerm" || process.ignoresTerm === true) &&
					signal === "-TERM");
			sandbox.processes = sandbox.processes.filter(
				(process) =>
					survives(process) ||
					(byGroup ? process.pgid !== target : process.pid !== target),
			);
			return done(0);
		}
		if (command.cmd === "test") {
			const file = sandbox.files.get(args[1] ?? "");
			const ok =
				args[0] === "-s" ? (file?.length ?? 0) > 0 : file !== undefined;
			return done(ok ? 0 : 1);
		}
		if (command.cmd === "sha256sum") {
			const file = sandbox.files.get(args[0] ?? "");
			if (!file) return done(1, "", "No such file");
			const hex = createHash("sha256").update(file).digest("hex");
			return done(0, `${hex}  ${args[0]}\n`);
		}
		if (command.cmd === "rm") {
			for (const path of args.filter((arg) => !arg.startsWith("-")))
				sandbox.files.delete(path);
			return done(0);
		}
		if (command.cmd === "mv") {
			const [, from = "", to = ""] = args;
			const file = sandbox.files.get(from);
			if (!file) return done(1, "", "No such file");
			sandbox.files.set(to, file);
			sandbox.files.delete(from);
			return done(0);
		}
		if (command.cmd === "tail") {
			const file = sandbox.files.get(args[2] ?? "");
			return done(file ? 0 : 1, file ? new TextDecoder().decode(file) : "");
		}
		return done(0);
	}

	return {
		async getOrCreate(name, options: CreateOptions) {
			pending.delete(name);
			let sandbox = sandboxes.get(name);
			if (!sandbox) {
				sandbox = {
					sessions: [],
					files: new Map(),
					processes: [],
					pendingFiles: [],
					deferredLaunches: [],
					nextPid: 100,
				};
				sandboxes.set(name, sandbox);
				if (options.image !== undefined) images.set(name, options.image);
				if (options.networkPolicy !== undefined) {
					policies.set(name, options.networkPolicy);
					creationPolicies.set(name, options.networkPolicy);
				}
				return newSession(name, sandbox);
			}
			const session = current(sandbox);
			if (session?.running)
				return { sandbox: name, sessionId: session.id, status: "running" };
			const creation = creationPolicies.get(name);
			if (creation === undefined) policies.delete(name);
			else policies.set(name, creation);
			return newSession(name, sandbox);
		},
		async forkFrom(source, name, options) {
			pending.delete(name);
			const existing = sandboxes.get(name);
			if (existing && current(existing)?.running)
				throw new Error(`sandbox name ${name} is already in use`);
			const origin = sandboxes.get(source);
			const copy: FakeSandbox = {
				sessions: [],
				files: new Map(origin?.files),
				processes: [],
				pendingFiles: [],
				deferredLaunches: [],
				nextPid: 100,
			};
			sandboxes.set(name, copy);
			policies.set(name, options.networkPolicy);
			forks.push({ source, name });
			return newSession(name, copy);
		},
		forks: () => [...forks],
		async remove(name) {
			removed.push(name);
			sandboxes.delete(name);
			images.delete(name);
			policies.delete(name);
			creationPolicies.delete(name);
			pending.delete(name);
		},
		async currentSession(name) {
			const sandbox = sandboxes.get(name);
			const session = sandbox && current(sandbox);
			if (!session) return null;
			const left = pending.get(name) ?? 0;
			if (left > 0) {
				pending.set(name, left - 1);
				return { sandbox: name, sessionId: session.id, status: "pending" };
			}
			return {
				sandbox: name,
				sessionId: session.id,
				status: session.running ? "running" : "ended",
			};
		},
		async run(ref, command) {
			const sandbox = pinned(ref);
			log.push(command);
			if (command.detached) return launch(sandbox, command.args ?? []);
			return runPlain(sandbox, command);
		},
		async writeFiles(ref, files) {
			const sandbox = pinned(ref);
			for (const file of files)
				sandbox.files.set(file.path, bytesOf(file.content));
		},
		async readFile(ref, path, maxBytes) {
			const sandbox = pinned(ref);
			const content = sandbox.files.get(path);
			flushPending(sandbox);
			if (!content) return null;
			if (content.length > maxBytes)
				throw new FileTooLargeError(path, maxBytes);
			return new Uint8Array(content);
		},
		async stop(ref) {
			const sandbox = pinned(ref);
			if (hangingStop) await new Promise(() => {});
			stops.push(ref.sandbox);
			endCurrent(sandbox);
		},
		async update(ref, change) {
			pinned(ref);
			updates += 1;
			if (updateFailure && updateFailures > 0) {
				updateFailures -= 1;
				throw updateFailure;
			}
			policies.set(ref.sandbox, change.networkPolicy);
		},
		async extendTimeout(ref) {
			pinned(ref);
		},
		async listCommands(ref) {
			const sandbox = pinned(ref);
			if (listFailure) throw listFailure;
			const psFailure = failures.get("ps");
			if (psFailure)
				throw new Error(
					`ps exited with ${psFailure.exitCode}: ${psFailure.stderr}`,
				);
			const hide = hidden > 0;
			if (hide) hidden -= 1;
			const listed = [
				{ pid: 1, pgid: 1, startedAt: "T0", args: "init" },
				...(hide ? [] : sandbox.processes).map(infoOf),
			];
			if (psOutput === "empty") throw new Error("ps listed no processes");
			return listed;
		},
		sessionsCreated: (name) => sandboxes.get(name)?.sessions.length ?? 0,
		imageOf: (name) => images.get(name),
		removals: () => [...removed],
		stopCalls: () => [...stops],
		endSession(name) {
			const sandbox = sandboxes.get(name);
			if (sandbox) endCurrent(sandbox);
		},
		killProcessesMatching(name, token) {
			const sandbox = sandboxes.get(name);
			if (sandbox)
				sandbox.processes = sandbox.processes.filter(
					(process) => !process.args.split(" ").includes(token),
				);
		},
		putFile(name, path, content) {
			sandboxes.get(name)?.files.set(path, enc.encode(content));
		},
		getFile(name, path) {
			const file = sandboxes.get(name)?.files.get(path);
			return file ? new TextDecoder().decode(file) : null;
		},
		hasFile: (name, path) => sandboxes.get(name)?.files.has(path) ?? false,
		liveProcesses: (name) => (sandboxes.get(name)?.processes ?? []).map(infoOf),
		commandLog: () => [...log],
		failListCommands(error) {
			listFailure = error;
		},
		failLaunch(exitCode, stderr) {
			launchFailure = { exitCode, stderr };
		},
		hideProcesses(listings) {
			hidden = listings;
		},
		async commandResult(ref, commandId) {
			pinned(ref);
			return commandResults.get(commandId) ?? { exitCode: null, stderr: "" };
		},
		delayPidFile(delay) {
			delayPid = delay;
		},
		deferLaunches(defer) {
			deferLaunch = defer;
		},
		runDeferredLaunches(name) {
			const sandbox = sandboxes.get(name);
			if (!sandbox) return;
			const queued = sandbox.deferredLaunches;
			sandbox.deferredLaunches = [];
			for (const { args, sessionId } of queued)
				execLaunch(sandbox, args, sessionId);
		},
		setKillBehavior(behavior) {
			killBehavior = behavior;
		},
		setLaunchMode(mode, text) {
			launchMode = mode;
			if (text !== undefined) {
				launchLog = text;
				launchTextSet = true;
			}
		},
		setPsOutput(output) {
			psOutput = output;
		},
		addProcess(name, process) {
			const sandbox = sandboxes.get(name);
			const session = sandbox && current(sandbox);
			if (sandbox && session)
				sandbox.processes.push({
					startedAt: nextStart(),
					...process,
					sessionId: session.id,
				});
		},
		reusePid(name, pid, options = {}) {
			const sandbox = sandboxes.get(name);
			const session = sandbox && current(sandbox);
			if (!sandbox || !session?.running) return;
			sandbox.processes = sandbox.processes.filter((p) => p.pid !== pid);
			sandbox.processes.push({
				pid,
				pgid: options.pgid ?? pid,
				startedAt: nextStart(),
				args: options.args ?? "sleep 1",
				sessionId: session.id,
			});
		},
		failCommand(cmd, exitCode, stderr = "") {
			failures.set(cmd, { exitCode, stderr });
		},
		hangStop(hang) {
			hangingStop = hang;
		},
		wakeSession(name) {
			const sandbox = sandboxes.get(name);
			if (!sandbox) throw new Error("no such sandbox");
			endCurrent(sandbox);
			return newSession(name, sandbox);
		},
		holdPending(name, polls) {
			pending.set(name, polls);
		},
		policyOf: (name) => policies.get(name),
		updateCount: () => updates,
		failUpdate(error, times = Number.POSITIVE_INFINITY) {
			updateFailure = error;
			updateFailures = error ? times : 0;
		},
	};
}
