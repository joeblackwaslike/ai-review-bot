import assert from "node:assert/strict";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./config.js", async (orig) => {
	const actual = await orig<typeof import("./config.js")>();
	return { ...actual, getConfig: vi.fn(), getOpenAIAppConfig: vi.fn() };
});
vi.mock("./reviewers.js", async (orig) => {
	const actual = await orig<typeof import("./reviewers.js")>();
	return {
		...actual,
		getReviewerAppConfig: vi.fn(),
		listReviewerIds: vi.fn(),
		reviewerReadiness: vi.fn(),
	};
});
vi.mock("./auth.js", async (orig) => {
	const actual = await orig<typeof import("./auth.js")>();
	return { ...actual, resolveSubscriptionAuth: vi.fn() };
});
vi.mock("./audit.js", async (orig) => {
	const actual = await orig<typeof import("./audit.js")>();
	return { ...actual, runLocalAudit: vi.fn() };
});
vi.mock("./improve/octokit.js", async (orig) => {
	const actual = await orig<typeof import("./improve/octokit.js")>();
	return {
		...actual,
		installationApp: vi.fn(),
		installationOctokit: vi.fn(),
	};
});
vi.mock("./watch.js", async (orig) => {
	const actual = await orig<typeof import("./watch.js")>();
	return { ...actual, watchPr: vi.fn() };
});
vi.mock("./materialize/local-backend.js", async (orig) => {
	const actual = await orig<typeof import("./materialize/local-backend.js")>();
	return { ...actual, startLocalBackend: vi.fn() };
});
const drain = vi.hoisted(() => vi.fn(async () => {}));
const closeCredentials = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("./materialize/credential-server.js", () => ({
	startCredentialServer: vi.fn(async () => ({
		socketPath: "/sock",
		close: closeCredentials,
	})),
}));
vi.mock("./materialize/watch-credentials.js", () => ({
	mintRepoToken: vi.fn(async () => ({ token: "t", expiresAtMs: 1 })),
}));
vi.mock("./materialize/watch-tools.js", () => ({
	watchToolOpener: vi.fn(() => Object.assign(() => null, { drain })),
}));
vi.mock("./pricing.js", async (orig) => {
	const actual = await orig<typeof import("./pricing.js")>();
	return {
		...actual,
		primePrices: vi.fn(async () => {
			actual.setPriceTable({
				"anthropic/claude-sonnet-5-5": {
					input: 2,
					cachedInput: 0.2,
					output: 10,
				},
			});
			return 1;
		}),
	};
});
vi.mock("./replay/command.js", async (orig) => {
	const actual = await orig<typeof import("./replay/command.js")>();
	return { ...actual, runReplay: vi.fn() };
});
vi.mock("./cli-creds.js", async (orig) => {
	const actual = await orig<typeof import("./cli-creds.js")>();
	return {
		...actual,
		setCredential: vi.fn(),
		unsetCredential: vi.fn(),
		listCredentialSources: vi.fn(),
		resolveCliCredentials: vi.fn(),
	};
});

import { runLocalAudit } from "./audit.js";
import { resolveSubscriptionAuth } from "./auth.js";
import { cmdAudit, cmdCreds, cmdWatch, main, readHiddenLine } from "./cli.js";
import {
	listCredentialSources,
	resolveCliCredentials,
	setCredential,
	unsetCredential,
} from "./cli-creds.js";
import { getConfig, getOpenAIAppConfig } from "./config.js";
import { installationApp, installationOctokit } from "./improve/octokit.js";
import { startCredentialServer } from "./materialize/credential-server.js";
import { startLocalBackend } from "./materialize/local-backend.js";
import { mintRepoToken } from "./materialize/watch-credentials.js";
import { watchToolOpener } from "./materialize/watch-tools.js";
import { clearPriceTable, priceTableSize, primePrices } from "./pricing.js";
import { runReplay } from "./replay/command.js";
import { REVIEWER_TUNING } from "./reviewer-tuning.js";
import {
	getReviewerAppConfig,
	listReviewerIds,
	reviewerReadiness,
} from "./reviewers.js";
import { watchPr } from "./watch.js";

class ProcessExitError extends Error {
	constructor(readonly code: number) {
		super(`process.exit(${code})`);
	}
}

describe("cmdAudit credential validation", () => {
	beforeEach(() => {
		vi.mocked(getConfig).mockReset();
		vi.mocked(getOpenAIAppConfig).mockReset();
		vi.mocked(runLocalAudit).mockReset();
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	// Regression test for the unsafe `(err as Error).message` cast this diff
	// replaced: getConfig()/getOpenAIAppConfig() are untyped `unknown` at the
	// catch boundary, so a non-Error throw (a string, a plain object — plenty
	// of libraries and hand-rolled validators throw those) must still produce
	// a real, readable fatal message instead of silently printing "Error:
	// undefined", which is what `(err as Error).message` does when `err` has
	// no `.message` property.
	it("prints the real value when a config check throws a non-Error", async () => {
		vi.mocked(getConfig).mockImplementation(() => {
			// eslint-disable-next-line @typescript-eslint/no-throw-literal
			throw "GITHUB_APP_PRIVATE_KEY is not set";
		});

		await expect(cmdAudit([])).rejects.toThrow(ProcessExitError);

		expect(console.error).toHaveBeenCalledWith(
			"Error: GITHUB_APP_PRIVATE_KEY is not set",
		);
		expect(process.exit).toHaveBeenCalledWith(1);
		expect(runLocalAudit).not.toHaveBeenCalled();
	});

	// String(err) on a plain object collapses it to "[object Object]",
	// throwing away whatever detail it carried (and throws outright for a
	// null-prototype object). inspect() preserves that detail instead.
	it("preserves object detail instead of collapsing to [object Object]", async () => {
		vi.mocked(getConfig).mockImplementation(() => {
			// eslint-disable-next-line @typescript-eslint/no-throw-literal
			throw { code: "GITHUB_APP_PRIVATE_KEY is not set" };
		});

		await expect(cmdAudit([])).rejects.toThrow(ProcessExitError);

		const [message] = vi.mocked(console.error).mock.calls[0] as [string];
		expect(message).toContain("GITHUB_APP_PRIVATE_KEY is not set");
		expect(message).not.toContain("[object Object]");
	});

	it("still prints a real Error's message unchanged", async () => {
		vi.mocked(getConfig).mockImplementation(() => {
			throw new Error("OPENAI_APP_ID is not set");
		});

		await expect(cmdAudit([])).rejects.toThrow(ProcessExitError);

		expect(console.error).toHaveBeenCalledWith(
			"Error: OPENAI_APP_ID is not set",
		);
		expect(runLocalAudit).not.toHaveBeenCalled();
	});

	it("skips the credential check entirely for --dry-run", async () => {
		vi.mocked(getConfig).mockImplementation(() => {
			throw new Error("should never be reached");
		});
		vi.mocked(runLocalAudit).mockResolvedValue({
			artifacts: [],
			url: undefined,
			pr: undefined,
		} as unknown as Awaited<ReturnType<typeof runLocalAudit>>);

		await cmdAudit(["--dry-run"]);

		expect(getConfig).not.toHaveBeenCalled();
		expect(process.exit).not.toHaveBeenCalled();
	});
});

describe("cmdWatch reviewer tools", () => {
	const originalToolLoop = REVIEWER_TUNING.toolLoop;
	const stop = vi.fn(async () => {});
	const args = ["--pr", "5", "--repo", "o/r", "--reviewer", "claude"];

	beforeEach(() => {
		vi.mocked(listReviewerIds).mockReset().mockReturnValue(["claude"]);
		vi.mocked(reviewerReadiness)
			.mockReset()
			.mockReturnValue({ ready: true, missing: [] });
		vi.mocked(getReviewerAppConfig)
			.mockReset()
			.mockReturnValue({ appId: "a", privateKey: "k" } as never);
		vi.mocked(installationApp)
			.mockReset()
			.mockResolvedValue({
				app: {
					getInstallationOctokit: vi
						.fn()
						.mockResolvedValue({ request: vi.fn() }),
				} as never,
				installationId: 1,
			});
		vi.mocked(watchPr)
			.mockReset()
			.mockResolvedValue({ cycles: 1, reason: "merged" });
		stop.mockClear();
		drain.mockClear();
		closeCredentials.mockClear();
		vi.mocked(startCredentialServer).mockClear();
		vi.mocked(startLocalBackend)
			.mockReset()
			.mockResolvedValue({
				layout: {},
				env: {},
				credentialSocket: "/sock",
				credentialNonce: "n".repeat(32),
				stop,
			} as never);
		vi.mocked(watchToolOpener).mockClear();
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
	});

	afterEach(() => {
		REVIEWER_TUNING.toolLoop = originalToolLoop;
	});

	it("starts no backend and passes no openTools while the tool loop is off", async () => {
		REVIEWER_TUNING.toolLoop = false;

		await cmdWatch(args);

		expect(startLocalBackend).not.toHaveBeenCalled();
		expect(vi.mocked(watchPr).mock.calls[0]?.[0]).not.toHaveProperty(
			"openTools",
		);
	});

	it("starts the backend, hands watch an opener for the PR, and stops the backend after", async () => {
		REVIEWER_TUNING.toolLoop = true;

		await cmdWatch(args);

		expect(watchToolOpener).toHaveBeenCalledWith(expect.anything(), 5, {
			credentials: true,
			github: expect.objectContaining({ owner: "o", repo: "r" }),
		});
		expect(vi.mocked(watchPr).mock.calls[0]?.[0].openTools).toBeTypeOf(
			"function",
		);
		expect(drain).toHaveBeenCalledTimes(1);
		expect(stop).toHaveBeenCalledTimes(1);
		expect(drain.mock.invocationCallOrder[0]).toBeLessThan(
			stop.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("leaves Ctrl-C alone when there is no backend, and removes its handlers after a backend run", async () => {
		const before = process.listenerCount("SIGINT");
		let during = -1;
		vi.mocked(watchPr).mockImplementation(async () => {
			during = process.listenerCount("SIGINT");
			return { cycles: 1, reason: "merged" };
		});

		REVIEWER_TUNING.toolLoop = false;
		await cmdWatch(args);
		expect(during).toBe(before);

		REVIEWER_TUNING.toolLoop = true;
		await cmdWatch(args);
		expect(during).toBe(before + 1);
		expect(process.listenerCount("SIGINT")).toBe(before);
	});

	it("serves git credentials for the watched repository and closes them before stopping the backend", async () => {
		REVIEWER_TUNING.toolLoop = true;

		await cmdWatch(args);

		expect(startCredentialServer).toHaveBeenCalledWith(
			expect.objectContaining({ socketPath: "/sock", owner: "o", repo: "r" }),
		);
		expect(watchToolOpener).toHaveBeenCalledWith(expect.anything(), 5, {
			credentials: true,
			github: expect.objectContaining({ owner: "o", repo: "r" }),
		});
		expect(closeCredentials.mock.invocationCallOrder[0]).toBeLessThan(
			stop.mock.invocationCallOrder[0] ?? 0,
		);
	});

	it("asks the backend for git credentials", async () => {
		REVIEWER_TUNING.toolLoop = true;

		await cmdWatch(args);

		expect(startLocalBackend).toHaveBeenCalledWith(
			expect.objectContaining({ gitCredentials: true }),
		);
	});

	it("mints tokens for the watched repository through the first reviewer's installation", async () => {
		REVIEWER_TUNING.toolLoop = true;
		vi.mocked(mintRepoToken).mockClear();

		await cmdWatch(args);

		const { mintToken } =
			vi.mocked(startCredentialServer).mock.calls[0]?.[0] ?? {};
		const signal = new AbortController().signal;
		await mintToken?.(signal);
		expect(mintRepoToken).toHaveBeenLastCalledWith(
			expect.objectContaining({ getInstallationOctokit: expect.any(Function) }),
			1,
			"r",
			signal,
		);
		expect(mintRepoToken).toHaveBeenCalledWith(
			expect.anything(),
			1,
			"r",
			expect.any(AbortSignal),
		);
	});

	it("serves no credentials when the first token cannot be minted, and says why", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const error = vi.spyOn(console, "error").mockImplementation(() => {});
		vi.mocked(mintRepoToken).mockRejectedValueOnce(
			new Error("Unprocessable Entity"),
		);

		await cmdWatch(args);

		expect(startCredentialServer).not.toHaveBeenCalled();
		expect(watchToolOpener).toHaveBeenCalledWith(expect.anything(), 5, {
			credentials: false,
			github: expect.objectContaining({ owner: "o", repo: "r" }),
		});
		expect(error).toHaveBeenCalledWith(
			expect.stringContaining("git credentials unavailable"),
			expect.objectContaining({
				repo: "o/r",
				installationId: 1,
				reason: "Unprocessable Entity",
			}),
		);
		expect(closeCredentials).not.toHaveBeenCalled();
	});

	it("starts no credential server when the backend has no credential socket or did not start", async () => {
		REVIEWER_TUNING.toolLoop = true;
		vi.mocked(startLocalBackend).mockResolvedValueOnce({
			layout: {},
			env: {},
			credentialSocket: null,
			credentialNonce: null,
			stop,
		} as never);
		await cmdWatch(args);
		expect(startCredentialServer).not.toHaveBeenCalled();

		vi.mocked(startLocalBackend).mockRejectedValueOnce(new Error("locked"));
		await cmdWatch(args);
		expect(startCredentialServer).not.toHaveBeenCalled();
	});

	it("drains openings, then closes credentials, then stops the backend, and still stops it when closing credentials fails", async () => {
		REVIEWER_TUNING.toolLoop = true;
		closeCredentials.mockRejectedValueOnce(new Error("close failed"));

		await cmdWatch(args);

		const [drained, closed, stopped] = [
			drain.mock.invocationCallOrder[0] ?? 0,
			closeCredentials.mock.invocationCallOrder[0] ?? 0,
			stop.mock.invocationCallOrder[0] ?? 0,
		];
		expect(drained).toBeGreaterThan(0);
		expect(drained).toBeLessThan(closed);
		expect(closed).toBeLessThan(stopped);
		expect(stop).toHaveBeenCalledTimes(1);
	});

	it("tells the opener there are no credentials when the credential server cannot start", async () => {
		REVIEWER_TUNING.toolLoop = true;
		vi.mocked(startCredentialServer).mockRejectedValueOnce(
			new Error("EADDRINUSE"),
		);

		await cmdWatch(args);

		expect(watchToolOpener).toHaveBeenCalledWith(expect.anything(), 5, {
			credentials: false,
			github: expect.objectContaining({ owner: "o", repo: "r" }),
		});
	});

	it("on Ctrl-C closes credentials, stops the backend and exits once, even if SIGTERM follows", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation((() => undefined) as never);
		vi.mocked(watchPr).mockImplementation(async () => {
			process.emit("SIGINT", "SIGINT");
			process.emit("SIGTERM", "SIGTERM");
			await new Promise((resolve) => setTimeout(resolve, 30));
			return { cycles: 1, reason: "merged" };
		});

		await cmdWatch(args);

		expect(exit).toHaveBeenCalledTimes(1);
		expect(exit).toHaveBeenCalledWith(130);
		expect(closeCredentials.mock.invocationCallOrder[0]).toBeLessThan(
			stop.mock.invocationCallOrder[0] ?? 0,
		);
		exit.mockRestore();
	});

	it("handles Ctrl-C pressed while the credential server is still starting", async () => {
		REVIEWER_TUNING.toolLoop = true;
		const exit = vi
			.spyOn(process, "exit")
			.mockImplementation((() => undefined) as never);
		vi.mocked(startCredentialServer).mockImplementationOnce(async () => {
			process.emit("SIGINT", "SIGINT");
			await new Promise((resolve) => setTimeout(resolve, 30));
			return { socketPath: "/sock", close: closeCredentials };
		});

		await cmdWatch(args);

		expect(exit).toHaveBeenCalledWith(130);
		expect(stop).toHaveBeenCalled();
		exit.mockRestore();
	});

	it("stops the backend when watch throws, and keeps the watch error", async () => {
		REVIEWER_TUNING.toolLoop = true;
		vi.mocked(watchPr).mockRejectedValue(new Error("poll failed"));
		stop.mockRejectedValueOnce(new Error("lock release failed"));

		const before = [
			process.listenerCount("SIGINT"),
			process.listenerCount("SIGTERM"),
		];

		await expect(cmdWatch(args)).rejects.toThrow("poll failed");

		expect(stop).toHaveBeenCalledTimes(1);
		expect([
			process.listenerCount("SIGINT"),
			process.listenerCount("SIGTERM"),
		]).toEqual(before);
	});

	it("watches from the diff alone when the backend cannot start", async () => {
		REVIEWER_TUNING.toolLoop = true;
		vi.mocked(startLocalBackend).mockRejectedValue(
			new Error("local backend already running"),
		);

		await cmdWatch(args);

		expect(vi.mocked(watchPr).mock.calls[0]?.[0]).not.toHaveProperty(
			"openTools",
		);
	});
});

describe("cmdWatch", () => {
	let claudeGetInstallationOctokit: ReturnType<typeof vi.fn>;
	let codexGetInstallationOctokit: ReturnType<typeof vi.fn>;

	beforeEach(() => {
		vi.mocked(listReviewerIds)
			.mockReset()
			.mockReturnValue(["claude", "codex", "gemini"]);
		vi.mocked(reviewerReadiness)
			.mockReset()
			.mockImplementation((id) => ({
				ready: id !== "gemini",
				missing: id === "gemini" ? ["GEMINI_APP_ID"] : [],
			}));
		vi.mocked(getReviewerAppConfig)
			.mockReset()
			.mockImplementation(
				(id) =>
					({
						appId: `${id}-app`,
						privateKey: `${id}-pem`,
					}) as unknown as ReturnType<typeof getReviewerAppConfig>,
			);
		vi.mocked(resolveSubscriptionAuth).mockReset();
		claudeGetInstallationOctokit = vi
			.fn()
			.mockResolvedValue({ request: vi.fn() });
		codexGetInstallationOctokit = vi
			.fn()
			.mockResolvedValue({ request: vi.fn() });
		vi.mocked(installationApp)
			.mockReset()
			.mockImplementation(async (appId) => ({
				app: {
					marker: appId,
					getInstallationOctokit:
						appId === "claude-app"
							? claudeGetInstallationOctokit
							: codexGetInstallationOctokit,
				} as never,
				installationId: appId === "claude-app" ? 1 : 2,
			}));
		vi.mocked(installationOctokit)
			.mockReset()
			.mockResolvedValue({ request: vi.fn() } as never);
		vi.mocked(watchPr)
			.mockReset()
			.mockResolvedValue({ cycles: 1, reason: "merged" });
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	it("requires --pr", async () => {
		await expect(cmdWatch(["--repo", "o/r"])).rejects.toThrow(ProcessExitError);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("rejects a non-numeric --pr value", async () => {
		await expect(cmdWatch(["--pr", "abc", "--repo", "o/r"])).rejects.toThrow(
			ProcessExitError,
		);
		expect(console.error).toHaveBeenCalledWith(
			"Error: --pr must be a positive integer, got: abc",
		);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("rejects an invalid --provider value", async () => {
		await expect(
			cmdWatch(["--pr", "5", "--repo", "o/r", "--provider", "bogus"]),
		).rejects.toThrow(ProcessExitError);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("rejects a non-positive --interval value", async () => {
		await expect(
			cmdWatch(["--pr", "5", "--repo", "o/r", "--interval", "0"]),
		).rejects.toThrow(ProcessExitError);
		expect(console.error).toHaveBeenCalledWith(
			"Error: --interval must be a positive integer, got: 0",
		);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("rejects a --repo value with no slash", async () => {
		await expect(cmdWatch(["--pr", "5", "--repo", "noSlash"])).rejects.toThrow(
			ProcessExitError,
		);
		expect(console.error).toHaveBeenCalledWith(
			"Error: --repo must be <owner>/<name>, got: noSlash",
		);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("rejects a --repo value with an extra slash instead of silently truncating", async () => {
		await expect(cmdWatch(["--pr", "5", "--repo", "o/r/x"])).rejects.toThrow(
			ProcessExitError,
		);
		expect(console.error).toHaveBeenCalledWith(
			"Error: --repo must be <owner>/<name>, got: o/r/x",
		);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("rejects a --repo value with an empty owner or repo segment", async () => {
		await expect(cmdWatch(["--pr", "5", "--repo", "/r"])).rejects.toThrow(
			ProcessExitError,
		);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("defaults to both providers, a conservative 5-minute interval, and passes the resolved targets to watchPr", async () => {
		await cmdWatch(["--pr", "5", "--repo", "o/r"]);

		expect(watchPr).toHaveBeenCalledTimes(1);
		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		expect(call.owner).toBe("o");
		expect(call.repo).toBe("r");
		expect(call.pullNumber).toBe(5);
		expect(call.intervalMs).toBe(300_000);
		expect(call.targets.map((t) => t.reviewer)).toEqual(["claude", "codex"]);
		// pollOctokit is built directly off the already-resolved claude
		// installation (target[0].app.getInstallationOctokit), not by
		// re-resolving the installation through a second installationOctokit()
		// call — that would be a redundant GET /installation round trip.
		expect(claudeGetInstallationOctokit).toHaveBeenCalledWith(1);
		expect(installationOctokit).not.toHaveBeenCalled();
	});

	// A stray ANTHROPIC_API_KEY/OPENAI_API_KEY in the environment must never
	// silently defeat watch's whole reason for existing (bypassing a funded
	// API key via subscription auth) — confirmed live 2026-08-18 dogfooding
	// this PR: resolveAuth (api-key-first) was wired in here and reused a
	// dead ANTHROPIC_API_KEY from .env instead of falling back to the
	// logged-in `claude` session.
	it("wires the subscription-only auth resolver, not the api-key-first one", async () => {
		await cmdWatch(["--pr", "5", "--repo", "o/r"]);

		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		await call.resolveAuthFor("claude");
		expect(resolveSubscriptionAuth).toHaveBeenCalledWith("anthropic");
	});

	it("--provider anthropic is an alias for --reviewer claude", async () => {
		await cmdWatch(["--pr", "5", "--repo", "o/r", "--provider", "anthropic"]);

		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		expect(call.targets.map((t) => t.reviewer)).toEqual(["claude"]);
		expect(getReviewerAppConfig).toHaveBeenCalledTimes(1);
	});

	it("--reviewer is repeatable", async () => {
		await cmdWatch([
			"--pr",
			"5",
			"--repo",
			"o/r",
			"--reviewer",
			"codex",
			"--reviewer",
			"claude",
		]);

		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		expect(call.targets.map((t) => t.reviewer)).toEqual(["codex", "claude"]);
	});

	it("rejects an unknown or not-ready --reviewer", async () => {
		await expect(
			cmdWatch(["--pr", "5", "--repo", "o/r", "--reviewer", "nope"]),
		).rejects.toThrow(ProcessExitError);
		expect(console.error).toHaveBeenCalledWith("Error: Unknown reviewer: nope");
		await expect(
			cmdWatch(["--pr", "5", "--repo", "o/r", "--reviewer", "gemini"]),
		).rejects.toThrow(ProcessExitError);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("exits when no enabled reviewer is ready for the CLI", async () => {
		vi.mocked(reviewerReadiness).mockReturnValue({
			ready: false,
			missing: ["X"],
		});
		await expect(cmdWatch(["--pr", "5", "--repo", "o/r"])).rejects.toThrow(
			ProcessExitError,
		);
		expect(console.error).toHaveBeenCalledWith(
			"Error: no enabled reviewer is ready for the CLI",
		);
		expect(watchPr).not.toHaveBeenCalled();
	});

	it("--interval converts seconds to milliseconds", async () => {
		await cmdWatch(["--pr", "5", "--repo", "o/r", "--interval", "15"]);

		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		expect(call.intervalMs).toBe(15_000);
	});

	it("leaves the circuit breaker on watch.ts's own default by default", async () => {
		await cmdWatch(["--pr", "5", "--repo", "o/r"]);

		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		expect(call.circuitBreaker).toBeUndefined();
	});

	// ai-review-bot-599: the circuit breaker (watch.ts) is the mechanical
	// default; --no-circuit-breaker is the deliberate, explicit escape hatch
	// for e.g. a final confirmation pass the operator has already decided to
	// run unthrottled.
	it("--no-circuit-breaker disables the circuit breaker", async () => {
		await cmdWatch(["--pr", "5", "--repo", "o/r", "--no-circuit-breaker"]);

		const call = vi.mocked(watchPr).mock.calls[0]?.[0];
		assert(call);
		expect(call.circuitBreaker).toBe(false);
	});
});

describe("main credential-resolution dispatch", () => {
	const originalArgv = process.argv;

	beforeEach(() => {
		vi.mocked(resolveCliCredentials).mockReset().mockResolvedValue(undefined);
		vi.mocked(listCredentialSources).mockReset().mockResolvedValue({
			GITHUB_APP_ID: "absent",
			GITHUB_APP_PRIVATE_KEY: "absent",
			OPENAI_APP_ID: "absent",
			OPENAI_APP_PRIVATE_KEY: "absent",
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	afterEach(() => {
		process.argv = originalArgv;
	});

	// This is the actual regression ai-review-bot-yyn fixes: the CLI must
	// resolve credentials (Keychain/XDG) before any subcommand that needs
	// them runs, so watch/review/audit work when the globally npm-linked
	// binary is invoked from outside this repo. Locking the dispatch guard
	// in main() under test — not just resolveCliCredentials()'s own
	// internal logic — is what would actually catch a future regression
	// where a new subcommand is added above the check, or the check is
	// accidentally removed.
	it("resolves credentials before dispatching a normal subcommand", async () => {
		process.argv = ["node", "dist/cli.js", "unknown-subcommand"];
		await expect(main()).rejects.toThrow(ProcessExitError);
		expect(resolveCliCredentials).toHaveBeenCalled();
	});

	it("does not load prices for a subcommand that never prices a review", async () => {
		vi.mocked(primePrices).mockClear();
		process.argv = ["node", "dist/cli.js", "unknown-subcommand"];
		await expect(main()).rejects.toThrow(ProcessExitError);
		expect(resolveCliCredentials).toHaveBeenCalled();
		expect(primePrices).not.toHaveBeenCalled();
	});

	it("skips credential resolution for the creds subcommand itself", async () => {
		process.argv = ["node", "dist/cli.js", "creds", "list"];
		await main();
		expect(resolveCliCredentials).not.toHaveBeenCalled();
		expect(listCredentialSources).toHaveBeenCalled();
	});
});

describe("main price loading for replay", () => {
	const originalArgv = process.argv;
	afterEach(() => {
		process.argv = originalArgv;
	});

	it.each([
		["--seeds", "--plan"],
		["--experiment", "plan"],
		["--adjudicate", "x"],
	])("loads the price table before replay %s", async (...args) => {
		clearPriceTable();
		let sizeAtRun = -1;
		vi.mocked(runReplay).mockImplementation(async () => {
			sizeAtRun = priceTableSize();
			return 0;
		});
		process.argv = ["node", "dist/cli.js", "replay", ...args];
		await main();
		expect(sizeAtRun).toBeGreaterThan(0);
		expect(resolveCliCredentials).not.toHaveBeenCalled();
	});

	it("does not load prices for a plain offline replay", async () => {
		clearPriceTable();
		vi.mocked(primePrices).mockClear();
		vi.mocked(runReplay).mockResolvedValue(0);
		process.argv = ["node", "dist/cli.js", "replay"];
		await main();
		expect(primePrices).not.toHaveBeenCalled();
	});
});

describe("cmdCreds", () => {
	beforeEach(() => {
		vi.mocked(setCredential).mockReset().mockResolvedValue(undefined);
		vi.mocked(unsetCredential).mockReset().mockResolvedValue(undefined);
		vi.mocked(listCredentialSources).mockReset().mockResolvedValue({
			GITHUB_APP_ID: "absent",
			GITHUB_APP_PRIVATE_KEY: "absent",
			OPENAI_APP_ID: "absent",
			OPENAI_APP_PRIVATE_KEY: "absent",
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		vi.spyOn(console, "log").mockImplementation(() => {});
		vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
			throw new ProcessExitError(code ?? 0);
		}) as never);
	});

	// Validates varName against CLI_CREDENTIAL_VARS before writing to the
	// Keychain — an unrecognized <VAR> otherwise silently wrote an orphaned
	// entry that `resolveCliCredentials`/`creds list` never look at again; a
	// typo like `GITHUB_APPID` looked like it worked and failed only much
	// later, in `watch`, with no link back to the typo.
	it("rejects an unknown var name for set", async () => {
		await expect(cmdCreds(["set", "NOT_A_REAL_VAR", "x"])).rejects.toThrow(
			ProcessExitError,
		);

		expect(setCredential).not.toHaveBeenCalled();
		expect(console.error).toHaveBeenCalledWith(
			expect.stringMatching(/NOT_A_REAL_VAR.*GITHUB_APP_ID/),
		);
	});

	it("rejects an unknown var name for unset", async () => {
		await expect(cmdCreds(["unset", "NOT_A_REAL_VAR"])).rejects.toThrow(
			ProcessExitError,
		);

		expect(unsetCredential).not.toHaveBeenCalled();
	});

	it("accepts a known var name with a positional value", async () => {
		await cmdCreds(["set", "GITHUB_APP_ID", "the-value"]);

		expect(setCredential).toHaveBeenCalledWith("GITHUB_APP_ID", "the-value");
		expect(process.exit).not.toHaveBeenCalled();
	});

	it("accepts a known var name for unset", async () => {
		await cmdCreds(["unset", "GITHUB_APP_ID"]);

		expect(unsetCredential).toHaveBeenCalledWith("GITHUB_APP_ID");
	});

	// A value with unquoted spaces (`ai-review creds set VAR one two`) used to
	// silently store "one" and drop "two" with no error — the same
	// truncated-value failure mode the PEM shape check exists to catch, but
	// for any var, not just private keys.
	it("rejects extra positional arguments to set instead of silently dropping them", async () => {
		await expect(
			cmdCreds(["set", "GITHUB_APP_ID", "one", "two"]),
		).rejects.toThrow(ProcessExitError);

		expect(setCredential).not.toHaveBeenCalled();
	});

	it("rejects extra positional arguments to unset", async () => {
		await expect(cmdCreds(["unset", "GITHUB_APP_ID", "extra"])).rejects.toThrow(
			ProcessExitError,
		);

		expect(unsetCredential).not.toHaveBeenCalled();
	});

	// `unsetCredential` only ever deletes the Keychain entry — it has no path
	// to edit ~/.config/ai-review/.env. A var satisfied purely by that file
	// is untouched by `creds unset`, so the flat "Removed" message would be
	// false for exactly the vars where the XDG fallback matters.
	it("warns instead of claiming success when unset can't actually clear an XDG-only credential", async () => {
		vi.mocked(listCredentialSources).mockResolvedValue({
			GITHUB_APP_ID: "xdg",
			GITHUB_APP_PRIVATE_KEY: "absent",
			OPENAI_APP_ID: "absent",
			OPENAI_APP_PRIVATE_KEY: "absent",
		});

		await cmdCreds(["unset", "GITHUB_APP_ID"]);

		expect(unsetCredential).toHaveBeenCalledWith("GITHUB_APP_ID");
		expect(console.log).toHaveBeenCalledWith(
			expect.stringContaining("still set in ~/.config/ai-review/.env"),
		);
	});

	it("reports plain success when unset actually cleared the only source (Keychain)", async () => {
		vi.mocked(listCredentialSources).mockResolvedValue({
			GITHUB_APP_ID: "absent",
			GITHUB_APP_PRIVATE_KEY: "absent",
			OPENAI_APP_ID: "absent",
			OPENAI_APP_PRIVATE_KEY: "absent",
		});

		await cmdCreds(["unset", "GITHUB_APP_ID"]);

		expect(console.log).toHaveBeenCalledWith(
			"Removed GITHUB_APP_ID from the Keychain (if it was set).",
		);
	});

	// Only set/unset dispatch had coverage; a typo in the "list" branch would
	// have gone uncaught.
	it("dispatches list and prints presence + source for every known var", async () => {
		vi.mocked(listCredentialSources).mockResolvedValue({
			GITHUB_APP_ID: "keychain",
			GITHUB_APP_PRIVATE_KEY: "absent",
			OPENAI_APP_ID: "absent",
			OPENAI_APP_PRIVATE_KEY: "xdg",
		});

		await cmdCreds(["list"]);

		expect(listCredentialSources).toHaveBeenCalled();
		expect(console.log).toHaveBeenCalledWith("✓ GITHUB_APP_ID (Keychain)");
		expect(console.log).toHaveBeenCalledWith("✗ GITHUB_APP_PRIVATE_KEY");
		expect(console.log).toHaveBeenCalledWith("✗ OPENAI_APP_ID");
		expect(console.log).toHaveBeenCalledWith(
			expect.stringContaining(
				"✓ OPENAI_APP_PRIVATE_KEY (~/.config/ai-review/.env",
			),
		);
	});

	// A value passed as `creds set <VAR> <value>` sits in argv (visible to
	// `ps` for the life of the process) and typically lands in shell
	// history. When the value is omitted, read it through an injectable,
	// non-argv channel instead.
	it("reads the value from the injected reader when omitted", async () => {
		const readSecret = vi.fn().mockResolvedValue("from-reader");

		await cmdCreds(["set", "GITHUB_APP_ID"], { readSecret });

		expect(readSecret).toHaveBeenCalled();
		expect(setCredential).toHaveBeenCalledWith("GITHUB_APP_ID", "from-reader");
	});

	it("fails clearly when the injected reader returns nothing", async () => {
		const readSecret = vi.fn().mockResolvedValue("");

		await expect(
			cmdCreds(["set", "GITHUB_APP_ID"], { readSecret }),
		).rejects.toThrow(ProcessExitError);

		expect(setCredential).not.toHaveBeenCalled();
	});

	// Round 5 of PR #72 review (codexreviewbot): an earlier version of this
	// code refused *all* interactive private-key entry, which also rejected
	// the documented, correct single-line \n-escaped paste — not just the
	// truncation-prone raw multi-line paste it was meant to catch. Replaced
	// with a shape check on the resolved value instead of blocking the
	// channel outright.
	it("accepts a private-key value that looks like a complete single-line PEM", async () => {
		await cmdCreds([
			"set",
			"GITHUB_APP_PRIVATE_KEY",
			"-----BEGIN PRIVATE KEY-----\\nMIIEvQ\\n-----END PRIVATE KEY-----\\n",
		]);

		expect(setCredential).toHaveBeenCalledWith(
			"GITHUB_APP_PRIVATE_KEY",
			"-----BEGIN PRIVATE KEY-----\\nMIIEvQ\\n-----END PRIVATE KEY-----\\n",
		);
	});

	it("rejects a private-key value truncated to just the BEGIN line (the raw multi-line-paste failure mode)", async () => {
		await expect(
			cmdCreds([
				"set",
				"GITHUB_APP_PRIVATE_KEY",
				"-----BEGIN PRIVATE KEY-----",
			]),
		).rejects.toThrow(ProcessExitError);

		expect(setCredential).not.toHaveBeenCalled();
	});
});

describe("readHiddenLine", () => {
	// A TTY without `setRawMode` (some CI pseudo-TTYs, certain terminal
	// emulation layers) used to fall through silently to cooked mode, where
	// the terminal echoes every typed character despite the "input hidden"
	// prompt — a real secret-exposure regression in exactly the path meant
	// to avoid it. This must fail closed instead.
	it("rejects instead of silently echoing input when the terminal has no setRawMode support", async () => {
		const fakeStdin = Object.create(process.stdin, {
			setRawMode: { value: undefined, configurable: true },
		});
		const originalStdin = Object.getOwnPropertyDescriptor(process, "stdin");
		Object.defineProperty(process, "stdin", {
			value: fakeStdin,
			configurable: true,
		});
		try {
			await expect(readHiddenLine("Value: ")).rejects.toThrow(
				/not available on this terminal/,
			);
		} finally {
			if (originalStdin) Object.defineProperty(process, "stdin", originalStdin);
		}
	});
});
