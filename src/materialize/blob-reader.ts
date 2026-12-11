import {
	type ChildProcess,
	type ChildProcessByStdio,
	spawn,
} from "node:child_process";
import type { Readable, Writable } from "node:stream";
import { assertSha } from "./cache.js";

const DEFAULT_POOL_SIZE = 3;
const DEFAULT_MAX_BYTES = 2_000_000;
const BINARY_SNIFF_BYTES = 8192;
const LFS_PREFIX = "version https://git-lfs.github.com/spec/";
const HEADER_PATTERN =
	/^(?<oid>[0-9a-f]{40,64}) (?<type>blob|tree|commit) (?<size>\d+)$/;
const MAX_TIMER_MS = 2_147_483_647;
const DEFAULT_TIMEOUT_MS = 60_000;
const DEFAULT_CLOSE_GRACE_MS = 5_000;
const STDERR_TAIL_BYTES = 4096;
const MAX_PATH_BYTES = 4096;

/** One object read from the store; `content` is null for LFS pointers and oversize or missing data. */
export interface BlobResult {
	oid: string;
	type: "blob" | "tree" | "commit";
	size: number;
	content: Buffer | null;
	binary: boolean;
	lfsPointer: boolean;
	truncated: boolean;
}

/** Reads git objects by `rev:path` through pooled `cat-file --batch` children. */
export interface BlobReader {
	/**
	 * Reads `path` at `rev` (a 40 or 64 char lowercase hex commit id; anything
	 * else rejects as a caller bug). Resolves null when the object is missing,
	 * ambiguous, or the path is unsafe.
	 */
	read(rev: string, path: string): Promise<BlobResult | null>;
	/** Closes every child's stdin and waits for all of them to exit. */
	aclose(): Promise<void>;
}

interface ExitInfo {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	stderrTail: string;
	spawnError: string | null;
}

/** Thrown when a `git cat-file` child exits or closes its pipe mid-request, even after one respawn. */
export class PipeClosedError extends Error {
	readonly exitCode: number | null;
	readonly signal: NodeJS.Signals | null;
	readonly stderrTail: string;

	constructor(
		readonly info: ExitInfo,
		options?: { cause?: unknown },
	) {
		const how = info.spawnError
			? `spawn failed: ${info.spawnError}`
			: `exit ${info.exitCode}, signal ${info.signal}`;
		super(
			`git cat-file child closed its pipe (${how})${
				info.stderrTail ? `: ${info.stderrTail.trim()}` : ""
			}`,
			options,
		);
		this.name = "PipeClosedError";
		this.exitCode = info.exitCode;
		this.signal = info.signal;
		this.stderrTail = info.stderrTail;
	}
}

class ReadTimeoutError extends Error {
	constructor(ms: number) {
		super(`git cat-file read timed out after ${ms}ms`);
		this.name = "ReadTimeoutError";
	}
}

class ByteReader {
	private chunks: Buffer[] = [];
	private buffered = 0;
	private ended = false;
	private failure: Error | null = null;
	private wake: (() => void) | null = null;

	constructor(
		stream: Readable,
		private readonly closedError: () => PipeClosedError,
	) {
		stream.on("data", (chunk: Buffer) => {
			this.chunks.push(chunk);
			this.buffered += chunk.length;
			this.notify();
		});
	}

	end(): void {
		this.ended = true;
		this.notify();
	}

	fail(error: Error): void {
		this.failure ??= error;
		this.end();
	}

	async readUntilNul(): Promise<Buffer> {
		for (;;) {
			let offset = 0;
			for (const chunk of this.chunks) {
				const idx = chunk.indexOf(0);
				if (idx >= 0) {
					const out = Buffer.alloc(offset + idx);
					this.take(out.length, out);
					this.take(1, null);
					return out;
				}
				offset += chunk.length;
			}
			await this.fill();
		}
	}

	async readExact(n: number): Promise<Buffer> {
		while (this.buffered < n) await this.fill();
		const out = Buffer.alloc(n);
		this.take(n, out);
		return out;
	}

	async skip(n: number): Promise<void> {
		let remaining = n;
		while (remaining > 0) {
			const step = Math.min(remaining, this.buffered);
			if (step === 0) {
				await this.fill();
				continue;
			}
			this.take(step, null);
			remaining -= step;
		}
	}

	private notify(): void {
		const wake = this.wake;
		this.wake = null;
		wake?.();
	}

	private async fill(): Promise<void> {
		if (this.failure) throw this.failure;
		if (this.ended) throw this.closedError();
		await new Promise<void>((resolve) => {
			this.wake = resolve;
		});
	}

	private take(n: number, out: Buffer | null): void {
		let written = 0;
		while (written < n) {
			const head = this.chunks.shift();
			if (!head) throw new Error("ByteReader underflow");
			const used = Math.min(head.length, n - written);
			out && head.copy(out, written, 0, used);
			written += used;
			if (used < head.length) this.chunks.unshift(head.subarray(used));
		}
		this.buffered -= n;
	}
}

function killGroup(proc: ChildProcess): void {
	if (proc.pid === undefined) return;
	try {
		process.kill(-proc.pid, "SIGKILL");
	} catch {}
}

interface Child {
	proc: ChildProcessByStdio<Writable, Readable, Readable>;
	reader: ByteReader;
	exited: Promise<void>;
}

interface WorkerOptions {
	gitDir: string;
	env: Record<string, string>;
	maxBytes: number;
	timeoutMs: number;
	closeGraceMs: number;
}

function isObjectType(value: string | undefined): value is BlobResult["type"] {
	return value === "blob" || value === "tree" || value === "commit";
}

class Worker {
	busy = false;
	private child: Child | null = null;
	private readonly live = new Set<Child>();

	constructor(private readonly opts: WorkerOptions) {}

	async request(rev: string, path: string): Promise<BlobResult | null> {
		let first: unknown;
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.attempt(rev, path);
			} catch (error) {
				this.discard();
				if (!(error instanceof PipeClosedError)) throw error;
				if (attempt > 0) {
					error.cause = first;
					throw error;
				}
				first = error;
			}
		}
	}

	async close(): Promise<void> {
		this.child?.proc.stdin.end();
		this.child = null;
		const grace = setTimeout(() => {
			for (const child of this.live) killGroup(child.proc);
		}, this.opts.closeGraceMs);
		try {
			await Promise.all([...this.live].map((c) => c.exited));
		} finally {
			clearTimeout(grace);
		}
	}

	private spawnChild(): Child {
		const proc = spawn(
			"git",
			[`--git-dir=${this.opts.gitDir}`, "cat-file", "--batch", "-Z"],
			{
				env: this.opts.env,
				detached: true,
				stdio: ["pipe", "pipe", "pipe"],
			},
		);
		const info: ExitInfo = {
			exitCode: null,
			signal: null,
			stderrTail: "",
			spawnError: null,
		};
		let tail: Buffer = Buffer.alloc(0);
		proc.stderr.on("data", (chunk: Buffer) => {
			tail = Buffer.concat([tail, chunk]).subarray(-STDERR_TAIL_BYTES);
			info.stderrTail = tail.toString("utf8");
		});
		const reader = new ByteReader(proc.stdout, () => new PipeClosedError(info));
		proc.stdin.on("error", () => {});
		proc.on("error", (err) => {
			info.spawnError = err.message;
			reader.end();
		});
		const exited = new Promise<void>((resolve) => {
			proc.once("close", (code, signal) => {
				info.exitCode = code;
				info.signal = signal;
				reader.end();
				resolve();
			});
			proc.once("error", () => {
				resolve();
			});
		});
		const child: Child = { proc, reader, exited };
		this.live.add(child);
		void exited.then(() => this.live.delete(child));
		return child;
	}

	/** Kills the child's process group unless the leader already exited; surviving group members of an exited leader are not signalled. */
	private discard(): void {
		const proc = this.child?.proc;
		if (proc && proc.exitCode === null && proc.signalCode === null) {
			killGroup(proc);
		}
		this.child = null;
	}

	private async attempt(rev: string, path: string): Promise<BlobResult | null> {
		this.child ??= this.spawnChild();
		const { proc, reader } = this.child;
		const timer = setTimeout(() => {
			reader.fail(new ReadTimeoutError(this.opts.timeoutMs));
			killGroup(proc);
		}, this.opts.timeoutMs);
		try {
			proc.stdin.write(`${rev}:${path}\0`);
			return await this.parseResponse(reader);
		} finally {
			clearTimeout(timer);
		}
	}

	private async parseResponse(reader: ByteReader): Promise<BlobResult | null> {
		const header = (await reader.readUntilNul()).toString("utf8");
		const match = HEADER_PATTERN.exec(header);
		if (!match) {
			if (/ (missing|ambiguous)$/.test(header)) return null;
			throw new Error(`unexpected cat-file header: ${header}`);
		}
		const { oid, type, size: sizeText } = match.groups ?? {};
		if (oid === undefined || sizeText === undefined || !isObjectType(type)) {
			throw new Error(`unexpected cat-file header: ${header}`);
		}
		const size = Number(sizeText);
		const base = {
			oid,
			type,
			size,
			content: null,
			binary: false,
			lfsPointer: false,
			truncated: false,
		};

		if (type !== "blob") {
			await reader.skip(size + 1);
			return base;
		}
		if (size > this.opts.maxBytes) {
			await reader.skip(size + 1);
			return { ...base, truncated: true };
		}
		const content = await reader.readExact(size);
		await reader.skip(1);
		if (content.subarray(0, BINARY_SNIFF_BYTES).includes(0)) {
			return { ...base, binary: true };
		}
		if (
			content.subarray(0, LFS_PREFIX.length).toString("latin1") === LFS_PREFIX
		) {
			return { ...base, lfsPointer: true };
		}
		return { ...base, content };
	}
}

function isSafePath(path: string): boolean {
	if (path === "" || Buffer.byteLength(path) > MAX_PATH_BYTES) return false;
	if (path.includes("\0") || path.startsWith("/")) return false;
	if (path === "." || path.startsWith("./")) return false;
	const segments = path.split("/");
	return !segments.includes("..") && !segments.includes(".git");
}

function positiveInt(value: number | undefined, fallback: number): number {
	return value !== undefined && Number.isFinite(value) && value >= 1
		? Math.floor(value)
		: fallback;
}

/**
 * Creates a pool of `git cat-file --batch -Z` children, spawned lazily, one
 * request at a time per child. `env` is passed to git as-is. The
 * timer is armed per attempt, `timeoutMs` (default 60 s) each, so a read that
 * hits the one respawn retry can take about twice that; a timed-out child's
 * process group is killed and the read rejects without retry. Numeric options
 * that are not finite or below 1 fall back to their defaults. `closeGraceMs` bounds how long
 * `aclose()` waits for children to exit before killing them.
 */
export function createGitBlobReader(opts: {
	gitDir: string;
	env: Record<string, string>;
	poolSize?: number;
	maxBytes?: number;
	timeoutMs?: number;
	closeGraceMs?: number;
}): BlobReader {
	const poolSize = positiveInt(opts.poolSize, DEFAULT_POOL_SIZE);
	const workerOpts: WorkerOptions = {
		gitDir: opts.gitDir,
		env: opts.env,
		maxBytes: positiveInt(opts.maxBytes, DEFAULT_MAX_BYTES),
		timeoutMs: Math.min(
			MAX_TIMER_MS,
			positiveInt(opts.timeoutMs, DEFAULT_TIMEOUT_MS),
		),
		closeGraceMs: Math.min(
			MAX_TIMER_MS,
			positiveInt(opts.closeGraceMs, DEFAULT_CLOSE_GRACE_MS),
		),
	};
	const workers: Worker[] = [];
	const waiters: Array<(worker: Worker) => void> = [];
	const inFlight = new Set<Promise<unknown>>();
	let closed = false;

	function acquire(): Promise<Worker> {
		let worker = workers.find((w) => !w.busy);
		if (!worker && workers.length < poolSize) {
			worker = new Worker(workerOpts);
			workers.push(worker);
		}
		if (worker) {
			worker.busy = true;
			return Promise.resolve(worker);
		}
		return new Promise((resolve) => waiters.push(resolve));
	}

	function release(worker: Worker): void {
		const next = waiters.shift();
		if (next) next(worker);
		else worker.busy = false;
	}

	async function run(rev: string, path: string): Promise<BlobResult | null> {
		const worker = await acquire();
		try {
			return await worker.request(rev, path);
		} finally {
			release(worker);
		}
	}

	return {
		read(rev, path) {
			if (closed) return Promise.reject(new Error("BlobReader is closed"));
			try {
				assertSha("rev", rev);
			} catch (error) {
				return Promise.reject(error);
			}
			if (!isSafePath(path)) return Promise.resolve(null);
			const pending = run(rev, path);
			inFlight.add(pending);
			const forget = () => inFlight.delete(pending);
			pending.then(forget, forget);
			return pending;
		},
		async aclose() {
			closed = true;
			await Promise.allSettled([...inFlight]);
			await Promise.all(workers.map((w) => w.close()));
		},
	};
}
