import { createFakeKv } from "../feedback/kv.fake.js";
import type { KvClient } from "../feedback/kv.js";
import { newRunId } from "./run-id.js";

export type RunState =
	| "created"
	| "running"
	| "collected"
	| "posting"
	| "posting_unknown"
	| "posted"
	| "cancelled"
	| "fallback";

export interface RunRecord {
	state: RunState;
	updatedAt: number;
}

export interface Lease {
	runId: string;
	owner: string;
	token: string;
	ttlMs: number;
}

export interface RunStore {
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

/** RunStore over the shared Redis client. Lease checks are get-then-write, not
 * atomic: the client has no Lua, so a lease that expires between check and write
 * can still land one stale put. */
export function createKvRunStore(kv: KvClient): RunStore {
	const holds = async (lease: Lease) =>
		(await kv.get(leaseKey(lease.runId))) === lease.token;
	return {
		async get(runId) {
			const raw = await kv.get(recordKey(runId));
			return raw === null ? null : (JSON.parse(raw) as RunRecord);
		},
		async put(runId, record, lease) {
			if (lease.runId !== runId || !(await holds(lease)))
				throw new Error(`lease lost for run ${runId}`);
			await kv.set(
				recordKey(runId),
				JSON.stringify(record),
				RECORD_TTL_SECONDS,
			);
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
			if (!(await holds(lease))) return false;
			await kv.set(leaseKey(lease.runId), lease.token, ttlSeconds(lease.ttlMs));
			return true;
		},
		async releaseLease(lease) {
			if (await holds(lease)) await kv.del(leaseKey(lease.runId));
		},
	};
}

export function createMemoryRunStore(): RunStore {
	return createKvRunStore(createFakeKv());
}
