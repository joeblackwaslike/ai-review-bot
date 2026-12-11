import { execFileSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { type ReviewPassResult, runReviewPasses } from "../audit.js";
import { isSettled, type LedgerEntry } from "../ledger/types.js";
import { logGateRun } from "../mistakes/gate-events.js";
import type { MistakeLog } from "../mistakes/log.js";
import type { ModelReview } from "../review.js";
import {
	type AuditFile,
	collectFilesFromRange,
	defaultGitRunner,
	diffHash,
	type GitRunner,
	listRangeChanges,
	nameStatusSince,
	resolveBase,
} from "../sources.js";
import {
	capFindings,
	formatReport,
	type GateFinding,
	toGateFinding,
	validateReport,
} from "./report.js";
import { applyRound, entryHead, withRenames } from "./round.js";
import { gateStorePath, loadStore, saveStore, storeKey } from "./store.js";

export type GateOptions = {
	cwd: string;
	owner: string;
	repo: string;
	base?: string | undefined;
	extra?: string | undefined;
	findingsFile?: string | undefined;
	storeDir?: string | undefined;
	runGit?: GitRunner | undefined;
	review?: ((files: AuditFile[]) => Promise<ReviewPassResult>) | undefined;
	mistakes?: MistakeLog | undefined;
};

export type GateResult = {
	exitCode: 0 | 1;
	stdout: string;
	findings: GateFinding[];
};

const EMPTY_REVIEW: ModelReview = {
	event: "COMMENT",
	general_findings: [],
	inline_comments: [],
};

const storedDiff = (e: LedgerEntry) =>
	e.evidence.find((s) => s.startsWith("diff:"))?.slice("diff:".length);

function isAncestor(runGit: GitRunner, sha: string): boolean {
	try {
		runGit(["merge-base", "--is-ancestor", sha, "HEAD"]);
		return true;
	} catch {
		return false;
	}
}

/** Paths changed between `from` and HEAD (new path for a rename), and the renames themselves. */
function changesSince(
	runGit: GitRunner,
	from: string,
): { paths: string[]; renames: Map<string, string> } {
	const records = nameStatusSince(runGit, from);
	const renames = new Map<string, string>();
	for (const r of records) {
		if (r.code.startsWith("R") && r.oldPath !== null)
			renames.set(r.oldPath, r.path);
	}
	return { paths: records.map((r) => r.path), renames };
}

/** Renames from each path-bearing entry's head to HEAD, one diff per distinct head that is an ancestor of HEAD. */
function renamesByEntryHead(
	runGit: GitRunner,
	entries: readonly LedgerEntry[],
	head: string,
): Map<string, ReadonlyMap<string, string>> {
	const byHead = new Map<string, ReadonlyMap<string, string>>();
	const checked = new Set<string>();
	for (const e of entries) {
		const from = entryHead(e);
		if (e.path === null || from === undefined || checked.has(from)) continue;
		checked.add(from);
		if (from === head) byHead.set(from, new Map());
		else if (isAncestor(runGit, from))
			byHead.set(from, changesSince(runGit, from).renames);
	}
	return byHead;
}

/** Paths to re-review on a delta round: range paths changed since the last head, plus paths whose open entries (already renamed to HEAD paths) saw a different diff. */
function deltaPaths(
	changedSince: readonly string[],
	hashes: ReadonlyMap<string, string>,
	entries: readonly LedgerEntry[],
): Set<string> {
	const only = new Set(changedSince.filter((p) => hashes.has(p)));
	for (const e of entries) {
		if (isSettled(e) || e.path === null) continue;
		const hash = hashes.get(e.path);
		if (hash !== undefined && storedDiff(e) !== hash) only.add(e.path);
	}
	return only;
}

function formatText(findings: readonly GateFinding[]): string {
	if (findings.length === 0) return "ai-review gate: no findings.";
	const lines = findings.map((f) => {
		const where = f.file
			? ` ${f.file}${f.line === undefined ? "" : `:${f.line}`}`
			: "";
		const [title, ...rest] = f.description.split("\n");
		const body = rest.join("\n").trim();
		return `[${f.severity}] ${f.id}${where}\n  ${title}${body ? `\n  ${body.replaceAll("\n", "\n  ")}` : ""}`;
	});
	return `ai-review gate: ${findings.length} finding(s)\n\n${lines.join("\n\n")}`;
}

/** The repo top level for `cwd`, so cwd-relative git pathspecs match the repo-relative range paths; `cwd` itself outside a repo. */
export function gateRoot(cwd: string): string {
	try {
		const top = execFileSync("git", ["rev-parse", "--show-toplevel"], {
			cwd,
			encoding: "utf-8",
			stdio: ["ignore", "pipe", "ignore"],
		}).trim();
		return top || cwd;
	} catch {
		return cwd;
	}
}

/** Owner and repo for the store key from any origin URL or path: its last two path segments, `local` as owner when fewer exist, and the top-level directory name when there is no origin. */
export function gateRepoSlug(
	origin: string | null,
	topLevel: string,
): { owner: string; repo: string } {
	const fallback = topLevel.split("/").filter(Boolean).at(-1) ?? "repo";
	if (!origin) return { owner: "local", repo: fallback };
	const path =
		/^[a-z][a-z0-9+.-]*:\/\/[^/]*\/(.*)$/i.exec(origin)?.[1] ??
		/^[^/]+@[^:/]+:(.*)$/.exec(origin)?.[1] ??
		origin;
	const parts = path
		.replace(/\/+$/, "")
		.replace(/\.git$/, "")
		.split("/")
		.filter((p) => p !== "" && p !== "." && p !== "..");
	const repo = parts.at(-1) ?? fallback;
	return {
		owner: parts.length >= 2 ? (parts.at(-2) ?? "local") : "local",
		repo,
	};
}

/** One gate round over the branch's range: review what changed since the last round, update the store, and write or print the report. */
export async function runGate(opts: GateOptions): Promise<GateResult> {
	const startedAt = Date.now();
	const runGit = opts.runGit ?? defaultGitRunner(opts.cwd);
	const review =
		opts.review ??
		((files: AuditFile[]) =>
			runReviewPasses({
				files,
				meta: { owner: opts.owner, repo: opts.repo, ref: "range" },
				extraInstructions: opts.extra,
			}));

	const base = resolveBase(runGit, opts.base);
	const { mergeBase, changes } = listRangeChanges(runGit, base);
	const head = runGit(["rev-parse", "HEAD"]).trim();
	const storePath = gateStorePath(
		storeKey(runGit, opts.owner, opts.repo, mergeBase, opts.storeDir),
		opts.storeDir,
	);
	const { store, warning } = await loadStore(storePath);
	if (warning) console.error(warning);

	const surviving = changes.filter((c) => c.status !== "D");
	const hashes = new Map(
		surviving.map((c) => [
			c.path,
			diffHash(runGit, mergeBase, c.path, c.oldPath),
		]),
	);
	const renamesByHead = renamesByEntryHead(runGit, store.entries, head);

	const fullRescope =
		store.lastHead !== null && !isAncestor(runGit, store.lastHead);
	const since =
		store.lastHead === null || fullRescope
			? null
			: changesSince(runGit, store.lastHead);
	const only = since
		? deltaPaths(
				since.paths,
				hashes,
				withRenames(store.entries, renamesByHead, head),
			)
		: undefined;
	const files = await collectFilesFromRange({
		cwd: opts.cwd,
		changes,
		only,
		runGit,
	});
	const pass = files.length === 0 ? null : await review(files);
	const ran = (pass?.providerStats ?? []).filter((s) => s.succeeded > 0);

	const round = Math.max(0, ...store.entries.map((e) => e.round)) + 1;
	const result = applyRound({
		merged: pass?.merged ?? EMPTY_REVIEW,
		store,
		head,
		round,
		hashes,
		renamesByHead,
		reviewedPaths: only ?? "all",
		complete:
			pass === null ||
			(ran.length > 0 && ran.every((s) => s.attempted === s.succeeded)),
		providers: pass ? ran.map((s) => s.provider) : store.providers,
		fullRescope,
		storePath,
		idleProviders: (pass?.providerStats ?? []).filter((s) => s.succeeded === 0),
	});
	for (const w of result.warnings) console.error(w);

	const logMistakes = () => {
		if (!opts.mistakes) return;
		try {
			logGateRun({
				log: opts.mistakes,
				pass,
				round,
				mergeBase,
				headSha: head,
				durationSeconds: (Date.now() - startedAt) / 1000,
				before: store.entries,
				after: result.store.entries,
			});
		} catch (error) {
			console.error(
				`mistake log write failed: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
	};

	const suggestions = new Map(
		result.emitted.map(({ entry, suggestion }) => [entry.id, suggestion]),
	);
	const open = result.store.entries.filter(
		(e) =>
			!isSettled(e) &&
			(e.path !== null ||
				suggestions.has(e.id) ||
				e.evidence.includes(`head:${head}`)),
	);
	const { kept, dropped } = capFindings(
		open.map((e) => toGateFinding(e, suggestions.get(e.id))),
	);
	if (dropped > 0) {
		console.error(`Dropped ${dropped} finding(s) over the 500-finding cap.`);
	}
	const json = formatReport(kept);
	const problems = validateReport(json);
	if (problems.length > 0) {
		throw new Error(`Gate report failed validation: ${problems.join("; ")}`);
	}

	const save = (): Promise<boolean> =>
		saveStore(storePath, result.store, store.revision).then(
			({ merged }) => {
				if (merged) {
					console.error(
						`Another gate run saved ${storePath} during this one; the two histories were merged and the next round reviews the full range.`,
					);
				}
				return true;
			},
			(error: unknown) => {
				console.error(
					`Could not save gate history to ${storePath}: ${error instanceof Error ? error.message : String(error)}`,
				);
				return false;
			},
		);

	if (opts.findingsFile) {
		await writeFile(opts.findingsFile, json);
		if (await save()) logMistakes();
		return {
			exitCode: 0,
			stdout: `ai-review gate: ${kept.length} finding(s) written to ${opts.findingsFile}`,
			findings: kept,
		};
	}
	const stdout = formatText(kept);
	if (await save()) logMistakes();
	return {
		exitCode: kept.some((f) => f.severity === "error") ? 1 : 0,
		stdout,
		findings: kept,
	};
}
