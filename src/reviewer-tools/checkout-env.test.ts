import { describe, expect, it, vi } from "vitest";
import { toolEnvForCheckout } from "./checkout-env.js";

describe("toolEnvForCheckout", () => {
	it("marks the workspace untrusted because the checkout holds untrusted PR code", () => {
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		expect(env.ws.trusted).toBe(false);
	});

	it("logs each tool error code so a replay run records why calls failed", () => {
		const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
		const { env } = toolEnvForCheckout(
			{
				path: "/tmp/x",
				baseSha: "a".repeat(40),
				headSha: "b".repeat(40),
			} as never,
			[],
			undefined,
		);
		env.onToolError?.({ tool: "read_file", error: "tool_failed", detail: "x" });
		expect(log).toHaveBeenCalledWith("tool_error", {
			tool: "read_file",
			error: "tool_failed",
			detail: "x",
		});
	});
});
