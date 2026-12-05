import { describe, expect, it } from "vitest";
import { createFakeKv } from "../feedback/kv.fake.js";
import { interleaveBeforeWrite } from "./interleave.fake.js";

describe("interleaveBeforeWrite", () => {
	it("holds every concurrent write until the hook has finished", async () => {
		const inner = createFakeKv();
		const order: string[] = [];
		const kv = interleaveBeforeWrite(
			{
				...inner,
				set: async (...args) => {
					order.push("write");
					return inner.set(...args);
				},
			},
			async () => {
				await new Promise((resolve) => setTimeout(resolve, 5));
				order.push("hook");
			},
		);

		await Promise.all([kv.set("a", "1"), kv.set("b", "2")]);

		expect(order).toEqual(["hook", "write", "write"]);
	});
});
