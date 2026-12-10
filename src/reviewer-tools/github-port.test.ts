import { describe, expect, it } from "vitest";
import {
	describePortError,
	type OctokitLike,
	octokitGithubPort,
} from "./github-port.js";

function fake(
	over: Partial<{
		runs: unknown[];
		total: number;
		annotations: unknown[];
		issue: unknown;
		graphql: unknown;
	}> = {},
) {
	const calls: { name: string; args: unknown }[] = [];
	const octokit: OctokitLike = {
		rest: {
			checks: {
				listForRef: async (args) => {
					calls.push({ name: "listForRef", args });
					return {
						data: {
							total_count: over.total ?? (over.runs ?? []).length,
							check_runs: (over.runs ?? []) as never,
						},
					};
				},
				listAnnotations: async (args) => {
					calls.push({ name: "listAnnotations", args });
					return { data: (over.annotations ?? []) as never };
				},
			},
			issues: {
				get: async (args) => {
					calls.push({ name: "issues.get", args });
					return { data: over.issue as never };
				},
			},
		},
		graphql: (async (query: string, vars: unknown) => {
			calls.push({ name: "graphql", args: { query, vars } });
			return over.graphql as never;
		}) as OctokitLike["graphql"],
	};
	return { octokit, calls };
}

const target = { owner: "o", repo: "r", prNumber: 5 };

describe("octokitGithubPort", () => {
	it("maps check runs and reports the summary from the output", async () => {
		const { octokit, calls } = fake({
			runs: [
				{
					id: 9,
					name: "ci",
					status: "completed",
					conclusion: "failure",
					output: { summary: "2 failed" },
				},
				{
					id: 10,
					name: "x",
					status: "queued",
					conclusion: null,
					output: { summary: null },
				},
			],
		});
		const runs = await octokitGithubPort(octokit, target).checkRuns("abc");
		expect(runs.total).toBe(2);
		expect(runs.runs).toEqual([
			{
				id: 9,
				name: "ci",
				status: "completed",
				conclusion: "failure",
				summary: "2 failed",
			},
			{ id: 10, name: "x", status: "queued", conclusion: null, summary: "" },
		]);
		expect(calls[0]).toMatchObject({
			name: "listForRef",
			args: { owner: "o", repo: "r", ref: "abc" },
		});
	});

	it("maps annotations to path, start line, level and message", async () => {
		const { octokit } = fake({
			annotations: [
				{
					path: "a.ts",
					start_line: 4,
					annotation_level: "warning",
					message: "m",
				},
			],
		});
		expect(await octokitGithubPort(octokit, target).annotations(9)).toEqual({
			items: [{ path: "a.ts", startLine: 4, level: "warning", message: "m" }],
			full: false,
		});
	});

	it("reports an annotation page of 100 as full", async () => {
		const row = {
			path: "a.ts",
			start_line: 1,
			annotation_level: "notice",
			message: "m",
		};
		const { octokit } = fake({
			annotations: Array.from({ length: 100 }, () => row),
		});
		const out = await octokitGithubPort(octokit, target).annotations(9);
		expect(out.full).toBe(true);
	});

	it("reports the total when GitHub has more check runs than one page", async () => {
		const { octokit } = fake({ runs: [], total: 250 });
		const out = await octokitGithubPort(octokit, target).checkRuns("abc");
		expect(out.total).toBe(250);
	});

	it("caps a failure description at 200 characters and leaves out the request", () => {
		const err = Object.assign(new Error("x".repeat(500)), {
			status: 502,
			request: { headers: { authorization: "token SECRET" } },
		});
		const text = describePortError(err);
		expect(text).toHaveLength(200);
		expect(text.startsWith("502 x")).toBe(true);
		expect(text).not.toContain("SECRET");
	});

	it("reads closing issues for the pull request over GraphQL", async () => {
		const { octokit, calls } = fake({
			graphql: {
				repository: {
					pullRequest: {
						closingIssuesReferences: {
							pageInfo: { hasNextPage: true },
							nodes: [
								{
									number: 3,
									title: "T",
									body: "B",
									labels: { nodes: [{ name: "bug" }] },
									repository: { nameWithOwner: "O/r" },
								},
								{
									number: 4,
									title: "other",
									body: "",
									labels: { nodes: [] },
									repository: { nameWithOwner: "x/y" },
								},
							],
						},
					},
				},
			},
		});
		expect(await octokitGithubPort(octokit, target).closingIssues()).toEqual({
			issues: [
				{
					kind: "closing_issue",
					ref: "#3",
					title: "T",
					body: "B",
					labels: ["bug"],
				},
			],
			truncated: true,
			omitted: 1,
		});
		expect(calls[0]?.args).toMatchObject({
			vars: { owner: "o", repo: "r", number: 5 },
		});
	});

	it("reads one issue by reference", async () => {
		const { octokit, calls } = fake({
			issue: {
				number: 9,
				title: "T",
				body: null,
				labels: [{ name: "x" }, "y"],
			},
		});
		expect(await octokitGithubPort(octokit, target).issue("#9")).toEqual({
			kind: "referenced_issue",
			ref: "#9",
			title: "T",
			body: "",
			labels: ["x", "y"],
		});
		expect(calls[0]?.args).toMatchObject({ issue_number: 9 });
	});

	it("returns undefined for a pull request reference or a malformed one", async () => {
		const { octokit } = fake({
			issue: { number: 9, title: "T", body: "", labels: [], pull_request: {} },
		});
		const port = octokitGithubPort(octokit, target);
		expect(await port.issue("#9")).toBeUndefined();
		expect(await port.issue("nope")).toBeUndefined();
	});
});
