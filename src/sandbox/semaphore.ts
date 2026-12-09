import type { KvClient } from "../feedback/kv.js";
import { SEM_ACQUIRE } from "../feedback/kv-scripts.js";

export interface CountingSemaphoreOptions {
	key: string;
	limit: number;
	/** How long a permit lives without being re-acquired. A holder that crashes loses its permit after this. */
	ttlMs: number;
	clock(): number;
}

function assertPositiveInteger(name: string, value: number): void {
	if (!Number.isSafeInteger(value) || value <= 0)
		throw new RangeError(`${name} must be a positive integer`);
}

/** A Redis counting semaphore. Permits are scored by their expiry, so a holder
 * that dies without releasing frees its permit once `ttlMs` has passed. */
export class CountingSemaphore {
	constructor(
		private readonly kv: KvClient,
		private readonly options: CountingSemaphoreOptions,
	) {
		assertPositiveInteger("limit", options.limit);
		assertPositiveInteger("ttlMs", options.ttlMs);
	}

	/** Takes a permit for `holder` ("taken"), or refreshes the one it already holds ("held"). "full" when none is free. */
	async acquire(holder: string): Promise<"taken" | "held" | "full"> {
		const { key, limit, ttlMs, clock } = this.options;
		const admitted = await this.kv.eval(
			SEM_ACQUIRE,
			[key],
			[holder, String(Math.floor(clock())), String(ttlMs), String(limit)],
		);
		if (admitted === 1) return "taken";
		return admitted === 2 ? "held" : "full";
	}

	/** Gives the holder's permit back. Safe to call again or for a holder that never held one. */
	async release(holder: string): Promise<void> {
		await this.kv.zrem(this.options.key, holder);
	}
}
