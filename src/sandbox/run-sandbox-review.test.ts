import { describe, expect, it, vi } from "vitest";
import type { ReviewRunMessage } from "../scheduler.js";
import {
	BUDGET_SECONDS,
	createHarness,
	jobInput,
	ROOT,
	runInput,
} from "./backend.fake.js";
import { sandboxNameOf } from "./backend.js";
import { createPostDeps } from "./post-deps.js";
import {
	type Preparation,
	runSandboxReview,
	type SandboxReviewDeps,
} from "./run-sandbox-review.js";
import { createMemoryRunStore } from "./run-store.fake.js";
import { jobDirOf } from "./sbx-state.js";

const RUN = "r1";
const NAME = sandboxNameOf(7);
const DIR = jobDirOf(ROOT, RUN);
const HEAD = "a".repeat(40);
const DONE = JSON.stringify({
	state: "done",
	startedAt: "2026-12-05T12:00:00.000Z",
	updatedAt: "2026-12-05T12:00:01.000Z",
});
const FAILED = JSON.stringify({
	state: "failed",
	startedAt: "2026-12-05T12:00:00.000Z",
	updatedAt: "2026-12-05T12:00:01.000Z",
	error: "boom",
});

const message: ReviewRunMessage = {
	reviewer: "claude",
	owner: "o",
	repo: "r",
	pullNumber: 1,
	headSha: HEAD,
	action: "opened",
	installationId: 5,
	runId: RUN,
};

const finding = (path: string) => ({
	path,
	line: 3,
	severity: "P1",
	text: "This dereferences null.",
	agent: "bug-finder",
});

const findingsFile = (paths: string[]) =>
	JSON.stringify({
		findings: paths.map(finding),
		run: {
			model: "m",
			agents: [{ skill: "bug-finder", attempt: 1, status: "ok" }],
			usageByModel: {},
		},
	});

function setup(
	options: {
		findings?: string;
		finalStatus?: string;
		tickCount?: number;
		prepare?: () => Promise<Preparation>;
		head?: () => Promise<string>;
		overrides?: Partial<SandboxReviewDeps>;
		backendOverrides?: Record<string, unknown>;
		createReview?: (n: number) => Promise<{ id: number }>;
	} = {},
) {
	const harness = createHarness();
	const { client, time } = harness;
	const store = createMemoryRunStore();
	const { events } = harness;
	const reviews: { id: number; body: string; commit_id: string }[] = [];
	let creates = 0;
	let ticks = 0;
	const base = createPostDeps({
		octokit: { request: vi.fn() },
		owner: "o",
		repo: "r",
		pullNumber: 1,
		scheduleRescan: async () => undefined,
		emit: () => undefined,
	});
	const post = {
		...base,
		clock: () => time.now,
		listReviewsWithMarker: async (headSha: string, marker: string) =>
			reviews
				.filter((r) => r.commit_id === headSha && r.body.includes(marker))
				.map((r) => ({ id: r.id })),
		createReview: async (submission: { body: string; headSha: string }) => {
			creates++;
			if (options.createReview) return options.createReview(creates);
			const id = 100 + creates;
			reviews.push({
				id,
				body: submission.body,
				commit_id: submission.headSha,
			});
			return { id };
		},
		scheduleRescan: async () => undefined,
	};
	const reentry = {
		at: vi.fn(async () => true),
		diffOnly: vi.fn(async () => true),
	};
	const diffOnly = vi.fn(
		async (): Promise<"reviewed" | "superseded"> => "reviewed",
	);
	const claim = {
		acquire: vi.fn(async () => true),
		renew: vi.fn(async () => true),
		release: vi.fn(async () => undefined),
	};
	const checkRun = vi.fn(async () => undefined);
	const backend = Object.assign(Object.create(harness.backend), {
		...options.backendOverrides,
	});
	const deps: SandboxReviewDeps = {
		backend,
		store,
		post,
		reentry,
		claim,
		diffOnly,
		recordCheckRun: checkRun,
		prepare:
			options.prepare ??
			(async () => ({
				kind: "ready",
				run: {
					runInput: runInput(RUN),
					jobInput: jobInput(RUN),
					trustedDiff: {
						files: ["src/a.ts"],
						diffLines: new Map([["src/a.ts", new Set([3])]]),
					},
					trusted: {
						commentPrefix: "ai-review",
						reviewCount: 1,
						headSha: HEAD,
						reviewer: "claude",
						model: "anthropic/m",
					},
				},
			})),
		currentHead: options.head ?? (async () => HEAD),
		emit: (event) => {
			events.push(event);
		},
		clock: () => time.now,
		sleep: async (ms) => {
			time.now += ms;
			ticks++;
			if (ticks >= (options.tickCount ?? 2)) {
				client.putFile(NAME, `${DIR}/status.json`, options.finalStatus ?? DONE);
				client.putFile(
					NAME,
					`${DIR}/findings.json`,
					options.findings ?? findingsFile(["src/a.ts"]),
				);
			}
		},
		pollMs: 5000,
		jobBudgetMs: BUDGET_SECONDS * 1000,
		leaseOwner: "inv-1",
		...options.overrides,
	};
	const run = () => runSandboxReview(deps, message);
	return {
		...harness,
		deps,
		store,
		events,
		reviews,
		reentry,
		diffOnly,
		claim,
		checkRun,
		run,
		creates: () => creates,
	};
}

const launches = (client: { commandLog(): { cmd: string }[] }) =>
	client.commandLog().filter((c) => c.cmd === "setsid").length;

describe("runSandboxReview", () => {
	it("posts a validated COMMENT review for a finished job and releases the slot", async () => {
		const t = setup();

		await expect(t.run()).resolves.toBe("posted");

		expect(t.reviews).toHaveLength(1);
		expect(t.reviews[0]?.body).toContain("<!-- ai-review:run=r1 -->");
		expect(t.diffOnly).not.toHaveBeenCalled();
		expect((await t.store.get(RUN))?.state).toBe("posted");
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
		expect(t.events.map((e) => e.type)).toEqual(
			expect.arrayContaining(["sandbox_acquire", "job_start", "job_poll"]),
		);
	});

	it("falls back to diff-only when acquire throws", async () => {
		const t = setup({
			backendOverrides: {
				acquireSlot: async () => {
					throw new Error("no capacity");
				},
			},
		});

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.reviews).toHaveLength(0);
		expect(t.claim.release).toHaveBeenCalled();
		expect(t.events).toContainEqual(
			expect.objectContaining({ type: "sandbox_fallback", runId: RUN }),
		);
	});

	it("falls back when every finding is rejected", async () => {
		const t = setup({ findings: findingsFile(["not/in/the/pr.ts"]) });

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.creates()).toBe(0);
		expect(t.events).toContainEqual(
			expect.objectContaining({
				type: "sandbox_findings_rejected",
				reason: "every-finding-rejected",
			}),
		);
		expect(t.client.liveProcesses(NAME)).toEqual([]);
	});

	it("falls back when the job reports failure", async () => {
		const t = setup({ finalStatus: FAILED });

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.creates()).toBe(0);
	});

	it("enqueues a separate diff-only message when the failure leaves too little time", async () => {
		const t = setup({
			backendOverrides: {
				acquireSlot: async () => {
					throw new Error("no capacity");
				},
			},
		});
		t.deps.requestStartedAtMs = t.time.now - 700_000;

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.reentry.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.diffOnly).not.toHaveBeenCalled();
		expect((await t.store.get(RUN))?.state).toBe("fallback");
	});

	it("cancels and cleans up when the head moved during the run", async () => {
		let calls = 0;
		const t = setup({
			tickCount: 99,
			head: async () => (++calls > 1 ? "b".repeat(40) : HEAD),
			overrides: { headCheckEveryMs: 0 },
		});

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME)).toEqual([]);
		expect(t.creates()).toBe(0);
		expect(t.diffOnly).not.toHaveBeenCalled();
		expect((await t.store.get(RUN))?.state).toBe("cancelled");
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
	});

	it("a retry after the function died resumes polling", async () => {
		const t = setup();
		const slot = await t.backend.acquireSlot(runInput(RUN));
		await t.backend.startJob(slot, jobInput(RUN));
		const lease = await t.store.acquireLease(RUN, "dead", 1000);
		if (!lease) throw new Error("no lease");
		await t.store.put(RUN, { state: "running", updatedAt: t.time.now }, lease);
		await t.store.releaseLease(lease);
		expect(launches(t.client)).toBe(1);

		await expect(t.run()).resolves.toBe("posted");

		expect(launches(t.client)).toBe(1);
		expect(t.reviews).toHaveLength(1);
	});

	it("a retry whose head moved cancels the orphaned job and posts nothing", async () => {
		const t = setup({
			prepare: async () => ({ kind: "superseded" }),
		});
		const slot = await t.backend.acquireSlot(runInput(RUN));
		await t.backend.startJob(slot, jobInput(RUN));
		const lease = await t.store.acquireLease(RUN, "dead", 1000);
		if (!lease) throw new Error("no lease");
		await t.store.put(RUN, { state: "running", updatedAt: t.time.now }, lease);
		await t.store.releaseLease(lease);

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME)).toEqual([]);
		expect(t.creates()).toBe(0);
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
	});

	it("duplicate deliveries of one run do not double post", async () => {
		const t = setup();

		const [first, second] = await Promise.all([t.run(), t.run()]);
		const third = await t.run();

		expect([first, second].sort()).toEqual(["posted", "superseded"]);
		expect(third).toBe("posted");
		expect(t.reviews).toHaveLength(1);
		expect(t.creates()).toBe(1);
	});

	it("a PR with a standing REQUEST_CHANGES bot review goes diff-only", async () => {
		const acquireSlot = vi.fn();
		const t = setup({
			prepare: async () => ({
				kind: "diff-only",
				reason: "standing_changes_requested",
			}),
			backendOverrides: { acquireSlot },
		});

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(acquireSlot).not.toHaveBeenCalled();
	});

	it("never falls back once posting has started", async () => {
		const ambiguous = setup({
			createReview: async () => {
				throw Object.assign(new Error("bad gateway"), { status: 502 });
			},
		});

		await expect(ambiguous.run()).resolves.toBe("posted");

		expect(ambiguous.diffOnly).not.toHaveBeenCalled();
		expect(ambiguous.reentry.diffOnly).not.toHaveBeenCalled();
		expect(ambiguous.reentry.at).toHaveBeenCalledTimes(1);
		expect((await ambiguous.store.get(RUN))?.state).toBe("posting_unknown");

		const unclassified = setup({
			createReview: async () => {
				throw new Error("something odd");
			},
		});

		await expect(unclassified.run()).rejects.toThrow(/unclassified/);

		expect(unclassified.diffOnly).not.toHaveBeenCalled();
		expect((await unclassified.store.get(RUN))?.state).toBe("posting");
	});

	it("refreshes the sandbox network policy while a long job polls", async () => {
		const refreshPolicy = vi.fn(async () => undefined);
		const t = setup({ tickCount: 70, overrides: { refreshPolicy } });

		await expect(t.run()).resolves.toBe("posted");

		expect(refreshPolicy).toHaveBeenCalledTimes(1);
		expect(refreshPolicy).toHaveBeenCalledWith(NAME);
	});

	it("does not refresh the policy for a short job", async () => {
		const refreshPolicy = vi.fn(async () => undefined);
		const t = setup({ overrides: { refreshPolicy } });

		await t.run();

		expect(refreshPolicy).not.toHaveBeenCalled();
	});

	it("keeps going when a policy refresh fails", async () => {
		const refreshPolicy = vi.fn(async () => {
			throw new Error("lock busy");
		});
		const t = setup({ tickCount: 70, overrides: { refreshPolicy } });

		await expect(t.run()).resolves.toBe("posted");
	});

	it("keeps looking on a later re-entry and records the late review", async () => {
		let landed = false;
		const t = setup({
			createReview: async () => {
				landed = true;
				throw Object.assign(new Error("timeout"), { name: "TimeoutError" });
			},
		});
		const original = t.deps.post.listReviewsWithMarker;
		t.deps.post.listReviewsWithMarker = async (sha, marker) =>
			landed ? [{ id: 900 }] : original(sha, marker);

		await expect(t.run()).resolves.toBe("posted");
		await expect(t.run()).resolves.toBe("posted");

		expect((await t.store.get(RUN))?.state).toBe("posted");
		expect(t.creates()).toBe(1);
	});
});

const seedRecord = async (
	t: ReturnType<typeof setup>,
	record: Parameters<typeof t.store.put>[1],
) => {
	const lease = await t.store.acquireLease(RUN, "seed", 1000);
	if (!lease) throw new Error("no lease");
	await t.store.put(RUN, record, lease);
	await t.store.releaseLease(lease);
};

const failAcquire = {
	acquireSlot: async () => {
		throw new Error("no capacity");
	},
};

describe("job deadlines", () => {
	it("cancels, releases and falls back when the job never completes", async () => {
		const t = setup({ tickCount: 99_999 });

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.events).toContainEqual(
			expect.objectContaining({
				type: "sandbox_fallback",
				reason: "job_timeout",
			}),
		);
		expect(t.client.liveProcesses(NAME)).toEqual([]);
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.creates()).toBe(0);
	});

	it("hands off to a queued diff-only message when the function deadline hits first", async () => {
		const t = setup({ tickCount: 99_999 });
		t.deps.requestStartedAtMs = t.time.now - 340_000;

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.events).toContainEqual(
			expect.objectContaining({ reason: "job_timeout" }),
		);
		expect(t.client.liveProcesses(NAME)).toEqual([]);
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
		expect(t.reentry.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.diffOnly).not.toHaveBeenCalled();
	});
});

describe("the diff-only budget boundary", () => {
	it("runs inline with exactly 300s left and queues with one ms less", async () => {
		const inline = setup({ backendOverrides: failAcquire });
		inline.deps.requestStartedAtMs = inline.time.now - 440_000;
		await inline.run();
		expect(inline.diffOnly).toHaveBeenCalledTimes(1);
		expect(inline.reentry.diffOnly).not.toHaveBeenCalled();

		const queued = setup({ backendOverrides: failAcquire });
		queued.deps.requestStartedAtMs = queued.time.now - 440_001;
		await queued.run();
		expect(queued.reentry.diffOnly).toHaveBeenCalledTimes(1);
		expect(queued.diffOnly).not.toHaveBeenCalled();
	});

	it("keeps the fallback record when the handoff is refused and retries it", async () => {
		const t = setup({ backendOverrides: failAcquire });
		t.deps.requestStartedAtMs = t.time.now - 700_000;
		t.reentry.diffOnly.mockResolvedValueOnce(false);

		await expect(t.run()).rejects.toThrow(/hand the run/);
		expect((await t.store.get(RUN))?.state).toBe("fallback");

		await expect(t.run()).resolves.toBe("fallback");
		expect(t.reentry.diffOnly).toHaveBeenCalledTimes(2);
	});

	it("reports superseded when the inline diff-only review finds the head moved", async () => {
		const t = setup({ backendOverrides: failAcquire });
		t.diffOnly.mockResolvedValue("superseded");
		await expect(t.run()).resolves.toBe("superseded");
	});
});

describe("posting re-entry", () => {
	const ambiguous = async () => {
		throw Object.assign(new Error("bad gateway"), { status: 502 });
	};

	it("republishes at retryAtMs under the lookup tag, and rejects when it cannot", async () => {
		const t = setup({ createReview: ambiguous });
		await t.run();
		expect(t.reentry.at).toHaveBeenCalledWith(expect.any(Number), "lookup");

		const refused = setup({ createReview: ambiguous });
		refused.reentry.at.mockResolvedValue(false);
		await expect(refused.run()).rejects.toThrow(/lookup re-entry/);
	});

	it("ends unresolved after two ambiguous posts and never posts a third", async () => {
		const t = setup({ createReview: ambiguous });
		await t.run();
		t.time.now += 11 * 60_000;
		await t.run();
		t.time.now += 11 * 60_000;
		await t.run();
		await t.run();

		expect((await t.store.get(RUN))?.state).toBe("unresolved");
		expect(t.creates()).toBe(2);
	});

	it("does not post when the marker lookup fails on re-entry", async () => {
		const t = setup({ createReview: ambiguous });
		await t.run();
		t.time.now += 11 * 60_000;
		t.deps.post.listReviewsWithMarker = async () => {
			throw new Error("lookup inconclusive");
		};

		await expect(t.run()).rejects.toThrow(/inconclusive/);

		expect(t.creates()).toBe(1);
	});
});

describe("re-entry states", () => {
	const submissionFor = (headSha = HEAD) => ({
		owner: "o",
		repo: "r",
		pullNumber: 1,
		headSha,
		event: "COMMENT" as const,
		body: "stored <!-- ai-review:run=r1 -->",
		comments: [],
		checkRun: null,
		metadata: {},
	});

	it("posts a collected run's stored submission once without a new launch", async () => {
		const t = setup();
		const slot = await t.backend.acquireSlot(runInput(RUN));
		await t.backend.startJob(slot, jobInput(RUN));
		const lease = await t.store.acquireLease(RUN, "seed", 1000);
		if (!lease) throw new Error("no lease");
		await t.store.put(RUN, { state: "collected", updatedAt: 1 }, lease);
		const { storeSubmission } = await import("./posting.js");
		await storeSubmission(t.deps.post, t.store, lease, RUN, submissionFor());
		await t.store.releaseLease(lease);

		await expect(t.run()).resolves.toBe("posted");

		expect(t.creates()).toBe(1);
		expect(t.reviews[0]?.body).toBe("stored <!-- ai-review:run=r1 -->");
		expect(launches(t.client)).toBe(1);
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
	});

	it("does nothing for a cancelled run", async () => {
		const acquireSlot = vi.fn();
		const t = setup({ backendOverrides: { acquireSlot } });
		await seedRecord(t, { state: "cancelled", updatedAt: 1 });

		await expect(t.run()).resolves.toBe("superseded");

		expect(acquireSlot).not.toHaveBeenCalled();
		expect(t.claim.acquire).not.toHaveBeenCalled();
		expect(t.diffOnly).not.toHaveBeenCalled();
		expect(t.creates()).toBe(0);
	});

	it("runs the diff-only review once for a fallback run and frees the claim", async () => {
		const t = setup();
		await seedRecord(t, { state: "fallback", updatedAt: 1 });

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.claim.release).toHaveBeenCalledTimes(1);
		expect(t.claim.acquire).not.toHaveBeenCalled();
	});

	it("queues the handoff once for a fallback run with too little time", async () => {
		const t = setup();
		t.deps.requestStartedAtMs = t.time.now - 700_000;
		await seedRecord(t, { state: "fallback", updatedAt: 1 });

		await t.run();

		expect(t.reentry.diffOnly).toHaveBeenCalledTimes(1);
		expect(t.diffOnly).not.toHaveBeenCalled();
	});
});

describe("guards before the job", () => {
	it("falls back when prepare throws, without acquiring a slot", async () => {
		const acquireSlot = vi.fn();
		const t = setup({
			prepare: async () => {
				throw new Error("github 502");
			},
			backendOverrides: { acquireSlot },
		});

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.diffOnly).toHaveBeenCalledTimes(1);
		expect(acquireSlot).not.toHaveBeenCalled();
	});

	it("is superseded without preparing or launching when the claim is held elsewhere", async () => {
		const prepare = vi.fn();
		const t = setup({ prepare });
		t.claim.acquire.mockResolvedValue(false);

		await expect(t.run()).resolves.toBe("superseded");

		expect(prepare).not.toHaveBeenCalled();
		expect(launches(t.client)).toBe(0);
	});

	it("cancels its own job and is superseded when the claim is lost mid-poll", async () => {
		const t = setup({ tickCount: 99_999 });
		t.claim.renew
			.mockResolvedValueOnce(true)
			.mockResolvedValueOnce(true)
			.mockResolvedValue(false);

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME)).toEqual([]);
		expect(t.diffOnly).not.toHaveBeenCalled();
		expect(t.creates()).toBe(0);
	});

	it("schedules a busy re-entry for a held lease and touches no sandbox", async () => {
		const acquireSlot = vi.fn();
		const t = setup({ backendOverrides: { acquireSlot } });
		await t.store.acquireLease(RUN, "other", 60_000);

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.reentry.at).toHaveBeenCalledWith(t.time.now + 30_000, "busy");
		expect(acquireSlot).not.toHaveBeenCalled();
	});

	it("rejects when the busy re-entry cannot be scheduled", async () => {
		const t = setup();
		await t.store.acquireLease(RUN, "other", 60_000);
		t.reentry.at.mockResolvedValue(false);

		await expect(t.run()).rejects.toThrow(/busy re-entry/);
	});
});

describe("store failures", () => {
	it("rethrows a store error that is not a lease conflict", async () => {
		const t = setup();
		t.deps.store = {
			...t.store,
			put: async () => {
				throw new Error("redis down");
			},
		};

		await expect(t.run()).rejects.toThrow("redis down");
		expect(t.diffOnly).not.toHaveBeenCalled();
	});

	it("is superseded when a write is refused because the lease moved", async () => {
		const { LeaseConflictError } = await import("./run-store.js");
		const t = setup();
		t.deps.store = {
			...t.store,
			put: async () => {
				throw new LeaseConflictError(RUN);
			},
		};

		await expect(t.run()).resolves.toBe("superseded");
	});
});

describe("head recheck before storing", () => {
	it("supersedes when the head moved only after the job finished", async () => {
		const t = setup({ head: async () => "b".repeat(40) });

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.creates()).toBe(0);
		expect((await t.store.get(RUN))?.state).toBe("cancelled");
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
	});
});

describe("cleanup is best effort", () => {
	it("still falls back when recoverRun throws", async () => {
		const t = setup({
			backendOverrides: {
				...failAcquire,
				recoverRun: async () => {
					throw new Error("corrupt");
				},
			},
		});

		await expect(t.run()).resolves.toBe("fallback");
		expect(t.diffOnly).toHaveBeenCalledTimes(1);
	});
});

describe("cleanup after a lost lease", () => {
	function lossyStore(
		t: ReturnType<typeof setup>,
		successor: boolean,
		goodRenewals = 2,
	) {
		let held: Awaited<ReturnType<typeof t.store.acquireLease>> = null;
		let renewals = 0;
		return {
			...t.store,
			acquireLease: async (
				...args: Parameters<typeof t.store.acquireLease>
			) => {
				const lease = await t.store.acquireLease(...args);
				held ??= lease;
				return lease;
			},
			renewLease: async (lease: Parameters<typeof t.store.renewLease>[0]) => {
				if (++renewals <= goodRenewals) return t.store.renewLease(lease);
				if (held) {
					await t.store.releaseLease(held);
					held = null;
					if (successor) await t.store.acquireLease(RUN, "successor", 60_000);
				}
				return false;
			},
		};
	}

	it("leaves the job alone when a successor holds the lease", async () => {
		const t = setup({ tickCount: 99_999 });
		t.deps.store = lossyStore(t, true);

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME).length).toBeGreaterThan(0);
		expect(await t.kv.get(`run-released:${RUN}`)).toBeNull();
		expect(t.claim.release).not.toHaveBeenCalled();
	});

	it("cancels and releases its own job when nobody took over", async () => {
		const t = setup({ tickCount: 99_999 });
		t.deps.store = lossyStore(t, false);

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME)).toEqual([]);
		expect(t.claim.release).toHaveBeenCalledTimes(1);
		expect(await t.kv.get(`run-released:${RUN}`)).not.toBeNull();
	});

	it("skips recovering a run it no longer holds the lease for", async () => {
		const recoverRun = vi.fn(async () => null);
		const t = setup({ backendOverrides: { ...failAcquire, recoverRun } });
		t.deps.store = { ...t.store, renewLease: async () => false };

		await expect(t.run()).resolves.toBe("superseded");

		expect(recoverRun).not.toHaveBeenCalled();
		expect(t.diffOnly).not.toHaveBeenCalled();
	});

	it("does not cancel a successor's job from the fallback cleanup after the lease moved", async () => {
		const t = setup({ finalStatus: FAILED });
		t.deps.store = lossyStore(t, true, 3);

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME).length).toBeGreaterThan(0);
		expect(t.diffOnly).not.toHaveBeenCalled();
		expect(t.events.map((e) => e.type)).not.toContain("sandbox_fallback");
	});

	it("retries a failed lease check once before cleaning up", async () => {
		const t = setup({ tickCount: 99_999 });
		const store = lossyStore(t, false);
		let calls = 0;
		t.deps.store = {
			...store,
			acquireLease: async (...args) => {
				if (++calls === 2) throw new Error("kv blip");
				return store.acquireLease(...args);
			},
		};

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.client.liveProcesses(NAME)).toEqual([]);
	});

	it("rejects so the queue redelivers when the lease check keeps failing", async () => {
		const t = setup({ tickCount: 99_999 });
		const store = lossyStore(t, false);
		let calls = 0;
		t.deps.store = {
			...store,
			acquireLease: async (...args) => {
				if (++calls >= 2) throw new Error("kv down");
				return store.acquireLease(...args);
			},
		};

		await expect(t.run()).rejects.toThrow("kv down");
	});

	it("supersedes without a fallback when storing the submission loses the lease", async () => {
		const { LeaseConflictError } = await import("./run-store.js");
		const t = setup();
		t.deps.store = {
			...t.store,
			put: async (id, record, lease) => {
				if (record.submission) throw new LeaseConflictError(RUN);
				return t.store.put(id, record, lease);
			},
		};

		await expect(t.run()).resolves.toBe("superseded");

		expect(t.events.map((e) => e.type)).not.toContain("sandbox_fallback");
		expect(t.diffOnly).not.toHaveBeenCalled();
	});
});

describe("permission lookup failures", () => {
	it("fall back with a reason that names the lookup", async () => {
		const { PermissionLookupError } = await import("./admission.js");
		const t = setup({
			prepare: async () => {
				throw new PermissionLookupError(503);
			},
		});

		await expect(t.run()).resolves.toBe("fallback");

		expect(t.events).toContainEqual(
			expect.objectContaining({
				type: "sandbox_fallback",
				reason: "sender_permission_unavailable",
			}),
		);
	});
});

describe("the run lease during the inline diff-only fallback", () => {
	it.each([
		["a failed admission", false],
		["a re-entry on a stored fallback record", true],
	])("keeps renewing the lease while diff-only runs after %s and stops afterwards", async (_name, seeded) => {
		vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
		try {
			const t = setup({ backendOverrides: failAcquire });
			if (seeded) await seedRecord(t, { state: "fallback", updatedAt: 1 });
			const renew = vi.spyOn(t.store, "renewLease");
			let during = 0;
			t.diffOnly.mockImplementation(async () => {
				const before = renew.mock.calls.length;
				await vi.advanceTimersByTimeAsync(120_000);
				during = renew.mock.calls.length - before;
				return "reviewed";
			});

			await expect(t.run()).resolves.toBe("fallback");
			expect(during).toBeGreaterThanOrEqual(2);

			const after = renew.mock.calls.length;
			await vi.advanceTimersByTimeAsync(240_000);
			expect(renew.mock.calls.length).toBe(after);
		} finally {
			vi.useRealTimers();
		}
	});
});
