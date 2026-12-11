import type { Verdict } from "../feedback/types.js";

export type LedgerStatus =
	| "open"
	| "fixed"
	| "rejected"
	| "deferred"
	| "acknowledged"
	| "resolved";

export interface LedgerEntry {
	id: string;
	round: number;
	path: string | null;
	line: number | null;
	severity: string;
	title: string;
	body?: string | null | undefined;
	action?: string | undefined;
	fp?: string | undefined;
	sfp?: string | undefined;
	/** Posted by a quality or architecture agent; never blocks the verdict. */
	advisory?: true | undefined;
	/** Reaction verdicts on the posted comment, one per reactor. Set only for a comment carrying a single claim. */
	reactions?: Verdict[] | undefined;
	status: LedgerStatus;
	decidedBy: "author" | "reviewer" | null;
	reason: string | null;
	evidence: string[];
	/** Fixed only by a bare reply with no commit reference; a P0/P1 restatement still posts. */
	bare?: boolean | undefined;
	/** The comment's thread is resolved on GitHub, by the bot or anyone else; an open entry in a resolved thread is not held. */
	threadResolved?: true | undefined;
}

export type Ledger = LedgerEntry[];

export const isAcknowledged = (e: LedgerEntry): boolean =>
	e.status === "acknowledged";

/** Closed by the author or the bot. An acknowledged entry is still open. */
export const isSettled = (e: LedgerEntry): boolean =>
	e.status !== "open" && e.status !== "acknowledged";
