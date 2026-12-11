export interface LedgerLocation {
	path: string;
	line?: number | undefined;
}

export interface LedgerEntry {
	id: string;
	tool: string;
	input: unknown;
	returned: LedgerLocation[];
}

/** Records every tool call with the path and line pairs it returned, keyed by call id. The first entry for an id wins. */
export interface CallLedger {
	record(
		id: string,
		tool: string,
		input: unknown,
		returned: LedgerLocation[],
	): void;
	get(id: string): LedgerEntry | undefined;
	count(): number;
}

/** Create an in-memory call ledger. */
export function createCallLedger(): CallLedger {
	const entries = new Map<string, LedgerEntry>();
	return {
		record(id, tool, input, returned) {
			if (!entries.has(id)) entries.set(id, { id, tool, input, returned });
		},
		get: (id) => entries.get(id),
		count: () => entries.size,
	};
}
