import { describe, expect, it } from "vitest";
import { createCallLedger } from "./ledger.js";

describe("createCallLedger", () => {
	it("keeps the first entry when an id is recorded twice", () => {
		const ledger = createCallLedger();
		ledger.record("a", "read_file", { n: 1 }, [{ path: "x.ts", line: 1 }]);
		ledger.record("a", "search", { n: 2 }, []);
		expect(ledger.get("a")).toEqual({
			id: "a",
			tool: "read_file",
			input: { n: 1 },
			returned: [{ path: "x.ts", line: 1 }],
		});
		expect(ledger.count()).toBe(1);
	});
});
