import { randomBytes } from "node:crypto";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** A ULID: 48-bit millisecond timestamp plus 80 random bits, Crockford base32. */
export function newRunId(now: number = Date.now()): string {
	let time = "";
	let remaining = now;
	for (let i = 0; i < 10; i++) {
		time = CROCKFORD[remaining % 32] + time;
		remaining = Math.floor(remaining / 32);
	}
	let random = "";
	for (const byte of randomBytes(16)) random += CROCKFORD[byte % 32];
	return time + random;
}
