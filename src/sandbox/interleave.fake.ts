import type { KvClient } from "../feedback/kv.js";

/** Wraps a KvClient so `hook` runs once, just before the first mutating call
 * (set, del, eval). Models another process acting between a caller's read and
 * its write; an atomic script has no such gap, so the hook lands before it. */
export function interleaveBeforeWrite(
	kv: KvClient,
	hook: () => Promise<void> | void,
): KvClient {
	let fired = false;
	const gate = async () => {
		if (fired) return;
		fired = true;
		await hook();
	};
	return {
		...kv,
		set: async (...args) => {
			await gate();
			return kv.set(...args);
		},
		del: async (...keys) => {
			await gate();
			return kv.del(...keys);
		},
		eval: async (...args) => {
			await gate();
			return kv.eval(...args);
		},
	};
}
