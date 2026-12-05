import type { KvClient } from "../feedback/kv.js";

/** Wraps a KvClient so `hook` runs once, just before the first mutating call
 * (set, setNx, del, eval). Models another process acting after a caller's read
 * and before its write. A read-then-write caller sees the hook land in between;
 * a single atomic script has no such gap, so the hook lands before it and the
 * script's own compare decides. These tests prove the compare is against the
 * owner, not that Redis executes the script atomically. */
export function interleaveBeforeWrite(
	kv: KvClient,
	hook: () => Promise<void> | void,
): KvClient {
	let pending: Promise<void> | undefined;
	const gate = async () => {
		pending ??= Promise.resolve(hook());
		await pending;
	};
	return {
		...kv,
		set: async (...args) => {
			await gate();
			return kv.set(...args);
		},
		setNx: async (...args) => {
			await gate();
			return kv.setNx(...args);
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
