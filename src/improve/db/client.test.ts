import type { Pool } from "pg";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getDb, resetDbSingleton } from "./client.js";

describe("getDb", () => {
	afterEach(() => {
		resetDbSingleton();
		vi.unstubAllEnvs();
	});

	it("throws a clear error when DATABASE_URL is unset", () => {
		vi.stubEnv("DATABASE_URL", "");
		expect(() => getDb()).toThrow(/DATABASE_URL/);
	});

	it("returns the same instance on repeated calls", () => {
		vi.stubEnv("DATABASE_URL", "postgres://user:pw@localhost:5432/db");
		const a = getDb();
		const b = getDb();
		expect(a).toBe(b);
	});

	it("logs an idle pool error instead of leaving it unhandled", () => {
		vi.stubEnv("DATABASE_URL", "postgres://user:pw@localhost:5432/db");
		const err = vi.spyOn(console, "error").mockImplementation(() => {});
		const pool = (getDb() as unknown as { $client: Pool }).$client;
		expect(pool.listenerCount("error")).toBeGreaterThan(0);
		expect(() =>
			pool.emit("error", new Error("connection dropped")),
		).not.toThrow();
		expect(err).toHaveBeenCalled();
		err.mockRestore();
	});
});
