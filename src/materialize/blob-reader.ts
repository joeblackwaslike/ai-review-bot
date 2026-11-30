import { type ChildProcessByStdio, spawn } from "node:child_process";
import type { Readable, Writable } from "node:stream";

const DEFAULT_POOL_SIZE = 3;
const DEFAULT_MAX_BYTES = 2_000_000;
const BINARY_SNIFF_BYTES = 8192;
const LFS_PREFIX = "version https://git-lfs.github.com/spec/";
const HEADER_PATTERN = /^([0-9a-f]{40,64}) (blob|tree|commit) (\d+)$/;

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
	 * Reads `path` at `rev` from the object store. Resolves null when the
	 * object is missing, ambiguous, or the path is unsafe.
	 */
	read(rev: string, path: string): Promise<BlobResult | null>;
	/** Closes every child's stdin and waits for all of them to exit. */
	aclose(): Promise<void>;
}

class PipeClosedError extends Error {
	constructor() {
		super("git cat-file child closed its pipe");
		this.name = "PipeClosedError";
	}
}

class ByteReader {
	private chunks: Buffer[] = [];
	private buffered = 0;
	private ended = false;
	private wake: (() => void) | null = null;

	constructor(stream: Readable) {
		stream.on("data", (chunk: Buffer) => {
			this.chunks.push(chunk);
			this.buffered += chunk.length;
			this.notify();
		});
		stream.on("close", () => this.end());
		stream.on("error", () => this.end());
	}

	end(): void {
		this.ended = true;
		this.notify();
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
		if (this.ended) throw new PipeClosedError();
		await new Promise<void>((resolve) => {
			this.wake = resolve;
		});
	}

	private take(n: number, out: Buffer | null): void {
		let written = 0;
		while (written < n) {
			const head = this.chunks.shift();
			if (!head) break;
			const used = Math.min(head.length, n - written);
			out && head.copy(out, written, 0, used);
			written += used;
			if (used < head.length) this.chunks.unshift(head.subarray(used));
		}
		this.buffered -= n;
	}
}

interface Child {
	proc: ChildProcessByStdio<Writable, Readable, null>;
	reader: ByteReader;
	exited: Promise<void>;
}

interface WorkerOptions {
	gitDir: string;
	env: Record<string, string>;
	maxBytes: number;
}

class Worker {
	busy = false;
	private child: Child | null = null;
	private readonly exits: Promise<void>[] = [];

	constructor(private readonly opts: WorkerOptions) {}

	async request(rev: string, path: string): Promise<BlobResult | null> {
		for (let attempt = 0; ; attempt++) {
			try {
				return await this.attempt(rev, path);
			} catch (err) {
				this.discard();
				if (!(err instanceof PipeClosedError) || attempt > 0) throw err;
			}
		}
	}

	async close(): Promise<void> {
		this.child?.proc.stdin.end();
		this.child = null;
		await Promise.all(this.exits);
	}

	private spawnChild(): Child {
		const proc = spawn(
			"git",
			[`--git-dir=${this.opts.gitDir}`, "cat-file", "--batch", "-Z"],
			{ env: this.opts.env, stdio: ["pipe", "pipe", "ignore"] },
		);
		const reader = new ByteReader(proc.stdout);
		proc.stdin.on("error", () => {});
		proc.on("error", () => reader.end());
		const exited = new Promise<void>((resolve) => {
			proc.once("close", () => resolve());
			proc.once("error", () => resolve());
		});
		this.exits.push(exited);
		return { proc, reader, exited };
	}

	private discard(): void {
		this.child?.proc.kill("SIGKILL");
		this.child = null;
	}

	private async attempt(rev: string, path: string): Promise<BlobResult | null> {
		this.child ??= this.spawnChild();
		const { proc, reader } = this.child;
		proc.stdin.write(`${rev}:${path}\0`);

		const header = (await reader.readUntilNul()).toString("utf8");
		const match = HEADER_PATTERN.exec(header);
		if (!match) {
			if (/ (missing|ambiguous)$/.test(header)) return null;
			throw new Error(`unexpected cat-file header: ${header}`);
		}
		const [, oid, type, sizeText] = match as unknown as [
			string,
			string,
			BlobResult["type"],
			string,
		];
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

function isSafeRequest(rev: string, path: string): boolean {
	if (rev.includes("\0") || path.includes("\0")) return false;
	if (path.startsWith("/") || path === "." || path.startsWith("./")) {
		return false;
	}
	if (path === ".git" || path.startsWith(".git/")) return false;
	return !path.split("/").includes("..");
}

/**
 * Creates a pool of `git cat-file --batch -Z` children, spawned lazily, one
 * request at a time per child. `env` is passed to git as-is.
 */
export function createGitBlobReader(opts: {
	gitDir: string;
	env: Record<string, string>;
	poolSize?: number;
	maxBytes?: number;
}): BlobReader {
	const poolSize = Math.max(1, opts.poolSize ?? DEFAULT_POOL_SIZE);
	const workerOpts: WorkerOptions = {
		gitDir: opts.gitDir,
		env: opts.env,
		maxBytes: opts.maxBytes ?? DEFAULT_MAX_BYTES,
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
			if (!isSafeRequest(rev, path)) return Promise.resolve(null);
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
