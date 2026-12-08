import { z } from "zod";
import type { KvClient } from "../feedback/kv.js";
import {
	DEL_IF_EQ,
	EXPIRE_IF_EQ,
	SET_IF_HELD,
} from "../feedback/kv-scripts.js";
import { newRunId } from "./run-id.js";
import { storedSubmissionSchema } from "./submission.js";

const NEEDS_SUBMISSION = new Set([
	"posting",
	"posting_unknown",
	"failed",
	"unresolved",
]);

const recordSchema = z
	.object({
		state: z.enum([
			"created",
			"running",
			"collected",
			"posting",
			"posting_unknown",
			"posted",
			"cancelled",
			"fallback",
			"failed",
			"unresolved",
		]),
		updatedAt: z.number(),
		submission: storedSubmissionSchema.optional(),
		attempts: z.number().int().min(0).optional(),
		lookupDeadline: z.number().optional(),
		postedReviewId: z.number().int().optional(),
		rejectedStatus: z.number().int().optional(),
		rescanScheduledFor: z.number().int().min(0).optional(),
	})
	.superRefine((record, ctx) => {
		if (
			record.state === "posting_unknown" &&
			record.lookupDeadline === undefined
		)
			ctx.addIssue({
				code: "custom",
				path: ["lookupDeadline"],
				message: "required",
			});
		if (NEEDS_SUBMISSION.has(record.state) && record.submission === undefined)
			ctx.addIssue({
				code: "custom",
				path: ["submission"],
				message: "required",
			});
		if (record.state === "posted" && record.postedReviewId === undefined)
			ctx.addIssue({
				code: "custom",
				path: ["postedReviewId"],
				message: "required",
			});
	});

export type RunRecord = z.infer<typeof recordSchema>;
export type RunState = RunRecord["state"];

/** A record exists for the run but cannot be parsed. Recovery must stop rather
 * than treat it as a run that never started. The message carries no record content. */
export class CorruptRunRecordError extends Error {
	constructor(
		readonly runId: string,
		detail: string,
	) {
		super(`corrupt run record for ${runId}: ${detail}`);
		this.name = "CorruptRunRecordError";
	}
}

/** A write or renewal was refused because the lease is no longer the live one. */
export class LeaseConflictError extends Error {
	constructor(readonly runId: string) {
		super(`lease lost for run ${runId}`);
		this.name = "LeaseConflictError";
	}
}

export interface Lease {
	runId: string;
	owner: string;
	token: string;
	ttlMs: number;
}

export interface RunStore {
	/** Null only when no record exists; throws CorruptRunRecordError when one is unreadable. */
	get(runId: string): Promise<RunRecord | null>;
	/** Writes only while `lease` is still the live lease; otherwise throws. */
	put(runId: string, record: RunRecord, lease: Lease): Promise<void>;
	acquireLease(
		runId: string,
		owner: string,
		ttlMs: number,
	): Promise<Lease | null>;
	renewLease(lease: Lease): Promise<boolean>;
	releaseLease(lease: Lease): Promise<void>;
}

const RECORD_TTL_SECONDS = 7 * 24 * 60 * 60;

const recordKey = (runId: string) => `run:${runId}`;
const leaseKey = (runId: string) => `run-lease:${runId}`;
const ttlSeconds = (ttlMs: number) => Math.max(1, Math.ceil(ttlMs / 1000));

/** RunStore over the shared Redis client. Every lease check and its write run
 * as one Lua script, so a lease that moves mid-call cannot be overwritten. */
export function createKvRunStore(kv: KvClient): RunStore {
	return {
		async get(runId) {
			const raw = await kv.get(recordKey(runId));
			if (raw === null) return null;
			let json: unknown;
			try {
				json = JSON.parse(raw);
			} catch {
				throw new CorruptRunRecordError(runId, "invalid JSON");
			}
			const parsed = recordSchema.safeParse(json);
			if (!parsed.success)
				throw new CorruptRunRecordError(
					runId,
					`schema mismatch at ${parsed.error.issues
						.map(
							(issue) => `${issue.path.join(".") || "(root)"} (${issue.code})`,
						)
						.join(", ")}`,
				);
			return parsed.data;
		},
		async put(runId, record, lease) {
			const written =
				lease.runId === runId &&
				(await kv.eval(
					SET_IF_HELD,
					[leaseKey(lease.runId), recordKey(runId)],
					[lease.token, JSON.stringify(record), String(RECORD_TTL_SECONDS)],
				)) === 1;
			if (!written) throw new LeaseConflictError(runId);
		},
		async acquireLease(runId, owner, ttlMs) {
			const token = newRunId();
			const acquired = await kv.setNx(
				leaseKey(runId),
				token,
				ttlSeconds(ttlMs),
			);
			return acquired ? { runId, owner, token, ttlMs } : null;
		},
		async renewLease(lease) {
			const renewed = await kv.eval(
				EXPIRE_IF_EQ,
				[leaseKey(lease.runId)],
				[lease.token, String(ttlSeconds(lease.ttlMs))],
			);
			return renewed === 1;
		},
		async releaseLease(lease) {
			await kv.eval(DEL_IF_EQ, [leaseKey(lease.runId)], [lease.token]);
		},
	};
}
