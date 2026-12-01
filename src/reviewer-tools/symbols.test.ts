import { execFile } from "node:child_process";
import { mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { isolatedEnv } from "./git-env.js";
import { gitShowReader } from "./git-show-reader.js";
import { languageOf, lexicalDeclarations } from "./lexical-symbols.js";
import {
	findReferences,
	findSymbol,
	type SymbolEnv,
	symbolsOverview,
} from "./symbols.js";
import type {
	Declaration,
	Site,
	SymbolBackend,
	ToolError,
	Workspace,
} from "./types.js";

const dirs: string[] = [];

afterEach(async () => {
	await Promise.all(
		dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
	);
});

interface StubOptions {
	state?: "ready" | "unavailable" | "starting";
	decls?: Declaration[];
	overview?: Declaration[];
	sites?: Site[];
}

function stub(
	opts: StubOptions = {},
): SymbolBackend & { referenced: Declaration[] } {
	const referenced: Declaration[] = [];
	return {
		referenced,
		available: () => opts.state ?? "ready",
		symbols: async (path) =>
			(opts.overview ?? []).filter((d) => d.path === path),
		find: async (name, { path }) =>
			(opts.decls ?? []).filter(
				(d) => d.name === name && (path === undefined || d.path === path),
			),
		references: async (decl) => {
			referenced.push(decl);
			return opts.sites ?? [];
		},
	};
}

const decl = (
	path: string,
	line: number,
	end: number | null = null,
): Declaration => ({
	name: "target",
	path,
	line,
	end,
	kind: "function",
});

async function setup(
	files: Record<string, string>,
	backend: SymbolBackend,
	over: Partial<Workspace> = {},
	symlinks: Record<string, string> = {},
	envOver: Partial<SymbolEnv> = {},
) {
	const repo = await makeFixtureRepo(files, { symlinks });
	dirs.push(repo.dir);
	const ws: Workspace = {
		headRoot: repo.dir,
		baseRoot: async () => repo.dir,
		renamedFrom: () => undefined,
		excluded: () => false,
		skippedPaths: [],
		trusted: true,
		...over,
	};
	const env: SymbolEnv = {
		ws,
		backend,
		reader: gitShowReader(repo.dir, repo),
		...envOver,
	};
	return { env, repo };
}

function ok<T>(r: T | ToolError): T {
	if (r !== null && typeof r === "object" && "error" in r) {
		const e = r as ToolError;
		throw new Error(`${e.error}: ${e.message}`);
	}
	return r;
}

describe("find_symbol semantic", () => {
	it("sorts declarations by path then line", async () => {
		const files = { "b.ts": "x\n", "a.ts": "x\n" };
		const { env } = await setup(
			files,
			stub({ decls: [decl("b.ts", 1), decl("a.ts", 5), decl("a.ts", 2)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.precision).toBe("semantic");
		expect(page.items.map((i) => `${i.path}:${i.line}`)).toEqual([
			"a.ts:2",
			"a.ts:5",
			"b.ts:1",
		]);
	});

	it("reads source from the blob reader by line range, not from disk", async () => {
		const { env, repo } = await setup(
			{ "a.ts": "one\nfunction target() {\n  return 1;\n}\nfive\n" },
			stub({ decls: [decl("a.ts", 2, 4)] }),
		);
		await writeFile(join(repo.dir, "a.ts"), "disk\ndisk\ndisk\ndisk\n");
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items[0]?.source).toBe("function target() {\n  return 1;\n}");
	});

	it("drops an item whose path resolves outside the head root through a symlink", async () => {
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		dirs.push(outside);
		await writeFile(join(outside, "secret.ts"), "secret\n");
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("link.ts", 1), decl("a.ts", 1)] }),
			{},
			{ "link.ts": join(outside, "secret.ts") },
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["a.ts"]);
	});

	it("notes a skipped or failed dependency step", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{},
		);
		env.ws.degraded = ["python dependencies were skipped"];
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.notes).toContain("python dependencies were skipped");
	});

	it("rejects an empty name", async () => {
		const { env } = await setup({ "a.ts": "x\n" }, stub());
		const r = await findSymbol(env, { name: "", ref: "head" });
		expect(r).toMatchObject({ error: "bad_args" });
	});
});

describe("find_symbol semantic hardening", () => {
	it("matches a glob without a slash at any depth, like ripgrep", async () => {
		const { env } = await setup(
			{ "src/a.ts": "x\n", "src/b.py": "x\n" },
			stub({ decls: [decl("src/a.ts", 1), decl("src/b.py", 1)] }),
		);
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.ts" }),
		);
		expect(page.items.map((i) => i.path)).toEqual(["src/a.ts"]);
	});

	it("drops items under a symlinked directory that leads outside", async () => {
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		dirs.push(outside);
		await writeFile(join(outside, "secret.ts"), "secret\n");
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("linkdir/secret.ts", 1), decl("a.ts", 1)] }),
			{},
			{ linkdir: outside },
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["a.ts"]);
	});

	it("drops an item whose path does not exist", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("nope.ts", 1), decl("a.ts", 1)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["a.ts"]);
	});

	it("reads sources only for the returned page", async () => {
		const reads: string[] = [];
		const { env } = await setup(
			{ "a.ts": "x\n", "b.ts": "x\n", "c.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1), decl("b.ts", 1), decl("c.ts", 1)] }),
			{},
			{},
			{
				reader: {
					read: async (_ref, path) => {
						reads.push(path);
						return { kind: "text", text: "x", bytes: 1 };
					},
				},
			},
		);
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", limit: 2 }),
		);
		expect(page.items).toHaveLength(2);
		expect(reads).toEqual(["a.ts", "b.ts"]);
	});

	it("returns tool_failed when the blob reader throws", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{
				reader: {
					read: async () => {
						throw new Error("boom");
					},
				},
			},
		);
		const r = await findSymbol(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
	});

	it("returns empty source and a note when the blob is binary", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ reader: { read: async () => ({ kind: "binary" }) } },
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items[0]?.source).toBe("");
		expect(page.notes.join(" ")).toContain("source unavailable");
		expect(page.notes.join(" ")).toContain("binary");
	});

	it("reads one line when end is null and splits CRLF source", async () => {
		const text = "one\r\nfunction target() {\r\n  return 1;\r\n}\r\n";
		const { env } = await setup(
			{ "a.ts": text },
			stub({
				decls: [decl("a.ts", 2, 4)],
			}),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items[0]?.source).toBe("function target() {\n  return 1;\n}");
		const single = await setup(
			{ "a.ts": text },
			stub({ decls: [decl("a.ts", 2, null)] }),
		);
		const one = ok(
			await findSymbol(single.env, { name: "target", ref: "head" }),
		);
		expect(one.items[0]?.source).toBe("function target() {");
	});

	it("falls back to one line when end is before line", async () => {
		const { env } = await setup(
			{ "a.ts": "one\ntwo\nthree\n" },
			stub({ decls: [decl("a.ts", 2, 1)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items[0]?.source).toBe("two");
	});

	it("returns warming_up for a base call while the base checkout is preparing", async () => {
		const { env } = await setup({ "a.ts": "x\n" }, stub(), {
			baseRoot: async () => "warming_up",
		});
		const r = await findSymbol(env, { name: "target", ref: "base" });
		expect(r).toMatchObject({ error: "warming_up" });
		const o = await symbolsOverview(env, { path: "a.ts", ref: "base" });
		expect(o).toMatchObject({ error: "warming_up" });
	});
});

describe("symbols_overview", () => {
	it("returns semantic declarations sorted by line", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ overview: [decl("a.ts", 9), decl("a.ts", 3)] }),
		);
		const page = ok(await symbolsOverview(env, { path: "a.ts", ref: "head" }));
		expect(page.precision).toBe("semantic");
		expect(page.items.map((i) => i.line)).toEqual([3, 9]);
	});

	it("asks the backend for the requested file only", async () => {
		const asked: string[] = [];
		const backend = stub({
			overview: [decl("a.ts", 1), decl("b.ts", 2), decl("b.ts", 7)],
		});
		const { env } = await setup(
			{ "a.ts": "x\n", "b.ts": "x\n" },
			{
				...backend,
				symbols: async (path) => {
					asked.push(path);
					return backend.symbols(path);
				},
			},
		);
		const page = ok(await symbolsOverview(env, { path: "b.ts", ref: "head" }));
		expect(asked).toEqual(["b.ts"]);
		expect(page.items.map((i) => `${i.path}:${i.line}`)).toEqual([
			"b.ts:2",
			"b.ts:7",
		]);
	});

	it("rejects an escaping path", async () => {
		const { env } = await setup({ "a.ts": "x\n" }, stub());
		const r = await symbolsOverview(env, { path: "../a.ts", ref: "head" });
		expect(r).toMatchObject({ error: "bad_path" });
	});
});

describe("find_references semantic", () => {
	it("returns ambiguous listing both declarations when no path is given", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n", "b.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1), decl("b.ts", 4)] }),
		);
		const r = await findReferences(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "ambiguous" });
		const message = (r as ToolError).message;
		expect(message).toContain("a.ts:1");
		expect(message).toContain("b.ts:4");
	});

	it("lists at most 10 candidates in the ambiguous message", async () => {
		const files: Record<string, string> = {};
		const decls: Declaration[] = [];
		for (let i = 1; i <= 12; i++) {
			files[`f${String(i).padStart(2, "0")}.ts`] = "x\n";
			decls.push(decl(`f${String(i).padStart(2, "0")}.ts`, 1));
		}
		const { env } = await setup(files, stub({ decls }));
		const r = await findReferences(env, { name: "target", ref: "head" });
		const message = (r as ToolError).message;
		expect(message).toContain("12 declarations");
		expect(message).toContain("and 2 more");
		expect(message).not.toContain("f11.ts");
	});

	it("does not call same-line overloads ambiguous", async () => {
		const backend = stub({
			decls: [decl("a.ts", 1), { ...decl("a.ts", 1), kind: "overload" }],
			sites: [{ path: "a.ts", line: 2, context: "target()" }],
		});
		const { env } = await setup({ "a.ts": "x\ny\n" }, backend);
		const page = ok(await findReferences(env, { name: "target", ref: "head" }));
		expect(page.total).toBe(1);
		expect(backend.referenced).toHaveLength(1);
	});

	it("returns references for the declaration in the given path", async () => {
		const sites: Site[] = [
			{ path: "z.ts", line: 3, context: "target()" },
			{ path: "c.ts", line: 8, context: "target()" },
			{ path: "c.ts", line: 2, context: "target()" },
		];
		const backend = stub({
			decls: [decl("a.ts", 1), decl("b.ts", 4)],
			sites,
		});
		const { env } = await setup(
			{ "a.ts": "x\n", "b.ts": "x\n", "c.ts": "x\n", "z.ts": "x\n" },
			backend,
		);
		const page = ok(
			await findReferences(env, { name: "target", ref: "head", path: "b.ts" }),
		);
		expect(backend.referenced).toEqual([decl("b.ts", 4)]);
		expect(page.precision).toBe("semantic");
		expect(page.items.map((i) => `${i.path}:${i.line}`)).toEqual([
			"c.ts:2",
			"c.ts:8",
			"z.ts:3",
		]);
		expect(page.per_file).toEqual({ "c.ts": 2, "z.ts": 1 });
	});

	it("uses the single declaration when there is exactly one", async () => {
		const backend = stub({
			decls: [decl("a.ts", 1)],
			sites: [{ path: "a.ts", line: 7, context: "target()" }],
		});
		const { env } = await setup({ "a.ts": "x\n" }, backend);
		const page = ok(await findReferences(env, { name: "target", ref: "head" }));
		expect(page.total).toBe(1);
	});

	it("returns an empty page when nothing declares the name", async () => {
		const { env } = await setup({ "a.ts": "x\n" }, stub());
		const page = ok(await findReferences(env, { name: "target", ref: "head" }));
		expect(page.total).toBe(0);
		expect(page.items).toEqual([]);
		expect(page.notes).toContain(
			"no declaration of target found by the symbol server",
		);
	});

	it("drops reference sites that resolve outside the head root", async () => {
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		dirs.push(outside);
		await writeFile(join(outside, "secret.ts"), "target\n");
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({
				decls: [decl("a.ts", 1)],
				sites: [
					{ path: "link.ts", line: 1, context: "target" },
					{ path: "a.ts", line: 1, context: "target" },
				],
			}),
			{},
			{ "link.ts": join(outside, "secret.ts") },
		);
		const page = ok(await findReferences(env, { name: "target", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["a.ts"]);
	});
});

describe("lexical mode", () => {
	const files = {
		"src/a.ts": "export function target() {}\nconst other = target();\n",
		"src/b.py": "def target():\n    pass\n\ntarget()\n",
		"src/c.zig": "pub fn target() void {}\nrun();\n    target();\n",
	};

	it("labels find_symbol results lexical candidates when the backend is unavailable", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.ts" }),
		);
		expect(page.precision).toBe("lexical");
		expect(page.items).toEqual([
			{
				name: "target",
				path: "src/a.ts",
				line: 1,
				end: null,
				kind: "candidate",
				source: "",
			},
		]);
		expect(page.notes.join(" ")).toMatch(/lexical/);
	});

	it("reads the base checkout, not head, for ref base", async () => {
		const repo = await makeFixtureRepo(
			{
				"src/old.py": "def target():\n    pass\n",
				"src/both.py": "def target():\n    pass\n",
			},
			{
				second: {
					"src/old.py": null,
					"src/new.py": "def target():\n    pass\n",
					"src/both.py": "def renamed():\n    pass\n",
				},
			},
		);
		dirs.push(repo.dir);
		const baseParent = await mkdtemp(join(tmpdir(), "base-"));
		dirs.push(baseParent);
		const baseDir = join(baseParent, "wt");
		await promisify(execFile)(
			"git",
			["worktree", "add", "--detach", baseDir, repo.baseSha],
			{ cwd: repo.dir, env: isolatedEnv() },
		);
		const env: SymbolEnv = {
			ws: {
				headRoot: repo.dir,
				baseRoot: async () => baseDir,
				renamedFrom: () => undefined,
				excluded: () => false,
				skippedPaths: [],
				trusted: true,
			},
			backend: stub({ decls: [decl("src/new.py", 1)] }),
			reader: gitShowReader(repo.dir, repo),
		};
		const base = ok(
			await findSymbol(env, { name: "target", ref: "base", glob: "*.py" }),
		);
		expect(base.precision).toBe("lexical");
		expect(base.items.map((i) => i.path)).toEqual([
			"src/both.py",
			"src/old.py",
		]);
		const head = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.py" }),
		);
		expect(head.items.map((i) => i.path)).toEqual(["src/new.py"]);
	});

	it("uses lexical results while the backend is starting", async () => {
		const { env } = await setup(files, stub({ state: "starting" }));
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.py" }),
		);
		expect(page.precision).toBe("lexical");
	});

	it("uses lexical results for a language with no baked server", async () => {
		const { env } = await setup(
			files,
			stub({ decls: [decl("src/b.py", 1)] }),
			{},
			{},
			{
				semanticLanguages: new Set(["ts"]),
			},
		);
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.py" }),
		);
		expect(page.precision).toBe("lexical");
		expect(page.items.map((i) => i.path)).toEqual(["src/b.py"]);
	});

	it("returns word-boundary matches only for a language with no table entry", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.zig" }),
		);
		expect(page.items.map((i) => `${i.path}:${i.line}`)).toEqual([
			"src/c.zig:1",
			"src/c.zig:3",
		]);
		expect(page.items[0]?.kind).toBe("candidate");
	});

	it("lists declaration-like lines in a lexical overview", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(
			await symbolsOverview(env, { path: "src/a.ts", ref: "head" }),
		);
		expect(page.precision).toBe("lexical");
		expect(page.items).toEqual([
			{
				name: "target",
				path: "src/a.ts",
				line: 1,
				end: null,
				kind: "candidate",
			},
			{
				name: "other",
				path: "src/a.ts",
				line: 2,
				end: null,
				kind: "candidate",
			},
		]);
	});

	it("runs find_references as a word-boundary search", async () => {
		const { env } = await setup(
			{ "a.ts": "target();\nretarget();\n// target here\n" },
			stub({ state: "unavailable" }),
		);
		const page = ok(await findReferences(env, { name: "target", ref: "head" }));
		expect(page.precision).toBe("lexical");
		expect(page.items.map((i) => i.line)).toEqual([1, 3]);
		expect(page.per_file).toEqual({ "a.ts": 2 });
	});

	it("notes a degraded dependency step on lexical pages too", async () => {
		const { env } = await setup(
			{ "a.ts": "target();\n" },
			stub({ state: "unavailable" }),
		);
		env.ws.degraded = ["node install failed"];
		const page = ok(await findReferences(env, { name: "target", ref: "head" }));
		expect(page.notes).toContain("node install failed");
	});
});

describe("lexicalDeclarations", () => {
	it("has entries for ts, js, py, go and rust and none for others", () => {
		for (const lang of ["ts", "js", "py", "go", "rust"]) {
			expect(lexicalDeclarations(lang)).toBeInstanceOf(RegExp);
		}
		expect(lexicalDeclarations("zig")).toBeUndefined();
	});
});

describe("lexical references with a declaring path", () => {
	it("returns references in other files when a declaring path is given", async () => {
		const { env } = await setup(
			{
				"lib.ts": "export function target() {}\n",
				"use.ts": "import { target } from './lib';\ntarget();\n",
			},
			stub({ state: "unavailable" }),
		);
		const page = ok(
			await findReferences(env, {
				name: "target",
				ref: "head",
				path: "lib.ts",
			}),
		);
		expect(page.items.map((i) => `${i.path}:${i.line}`)).toEqual([
			"lib.ts:1",
			"use.ts:1",
			"use.ts:2",
		]);
	});
});

describe("repo paths with glob metacharacters", () => {
	const weird = [
		"app/[id]/page.tsx",
		"src/{a,b}/mod.ts",
		"src/star*/mod.ts",
		"src/what?/mod.ts",
	];

	it.each(weird)("lists declarations in %s lexically", async (path) => {
		const { env } = await setup(
			{ [path]: "export function target() {}\n" },
			stub({ state: "unavailable" }),
		);
		const page = ok(await symbolsOverview(env, { path, ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual([path]);
	});

	it("does not let a metacharacter path match sibling files", async () => {
		const { env } = await setup(
			{
				"app/[id]/page.tsx": "export function target() {}\n",
				"app/i/page.tsx": "export function target() {}\n",
			},
			stub({ state: "unavailable" }),
		);
		const page = ok(
			await symbolsOverview(env, { path: "app/[id]/page.tsx", ref: "head" }),
		);
		expect(page.items.map((i) => i.path)).toEqual(["app/[id]/page.tsx"]);
	});
});

describe("abort and backend failures", () => {
	const aborted = (): AbortSignal => AbortSignal.abort();

	it("rejects every tool when the signal is already aborted", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)], overview: [decl("a.ts", 1)] }),
			{},
			{},
			{ signal: aborted() },
		);
		await expect(
			findSymbol(env, { name: "target", ref: "head" }),
		).rejects.toThrow();
		await expect(
			findReferences(env, { name: "target", ref: "head" }),
		).rejects.toThrow();
		await expect(
			symbolsOverview(env, { path: "a.ts", ref: "head" }),
		).rejects.toThrow();
	});

	it("rethrows a backend failure caused by an abort", async () => {
		const controller = new AbortController();
		const backend: SymbolBackend = {
			...stub(),
			find: async () => {
				controller.abort();
				throw new Error("cancelled");
			},
		};
		const { env } = await setup(
			{ "a.ts": "x\n" },
			backend,
			{},
			{},
			{
				signal: controller.signal,
			},
		);
		await expect(
			findSymbol(env, { name: "target", ref: "head" }),
		).rejects.toThrow();
	});

	it("reports a thrown non-Error value in the detail only", async () => {
		const backend: SymbolBackend = {
			...stub(),
			find: async () => {
				throw "plain string";
			},
		};
		const { env } = await setup({ "a.ts": "x\n" }, backend);
		const r = await findSymbol(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
		expect((r as ToolError).message).not.toContain("plain string");
		expect((r as ToolError).detail).toBe("plain string");
	});

	it.each([
		["find_symbol", "find"],
		["symbols_overview", "symbols"],
		["find_references", "find"],
		["find_references sites", "references"],
	])("returns tool_failed when the backend throws in %s", async (label, method) => {
		const backend: SymbolBackend = {
			...stub({ decls: [decl("a.ts", 1)] }),
			[method]: async () => {
				throw new Error("backend down");
			},
		};
		const { env } = await setup({ "a.ts": "x\n" }, backend);
		const r =
			label === "symbols_overview"
				? await symbolsOverview(env, { path: "a.ts", ref: "head" })
				: label === "find_symbol"
					? await findSymbol(env, { name: "target", ref: "head" })
					: await findReferences(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
		expect((r as ToolError).message).not.toContain("backend down");
		expect((r as ToolError).detail).toBe("backend down");
	});

	it("returns tool_failed when available() throws", async () => {
		const backend: SymbolBackend = {
			...stub(),
			available: () => {
				throw new Error("probe failed");
			},
		};
		const { env } = await setup({ "a.ts": "x\n" }, backend);
		const r = await findSymbol(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
	});

	it("does not blame the symbol backend when the blob reader throws", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{
				reader: {
					read: async () => {
						throw new Error("blob boom");
					},
				},
			},
		);
		const r = await findSymbol(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
		expect((r as ToolError).message).not.toContain("symbol backend failed");
		expect((r as ToolError).message).not.toContain("blob boom");
		expect((r as ToolError).detail).toBe("blob boom");
	});

	it("passes the signal to the blob reader", async () => {
		const controller = new AbortController();
		const seen: (AbortSignal | undefined)[] = [];
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{
				signal: controller.signal,
				reader: {
					read: async (_ref, _path, signal) => {
						seen.push(signal);
						return { kind: "text", text: "x", bytes: 1 };
					},
				},
			},
		);
		ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(seen).toEqual([controller.signal]);
	});
});

describe("dropped backend results", () => {
	it("notes missing and excluded results and marks the total inexact", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n", "gen.ts": "x\n" },
			stub({ decls: [decl("nope.ts", 1), decl("gen.ts", 1), decl("a.ts", 1)] }),
			{ excluded: (p) => p === "gen.ts" },
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items.map((i) => i.path)).toEqual(["a.ts"]);
		expect(page.total_exact).toBe(false);
		expect(page.notes).toContain("2 results dropped: 1 missing, 1 excluded");
	});

	it("notes results outside the head checkout and invalid paths", async () => {
		const outside = await mkdtemp(join(tmpdir(), "outside-"));
		dirs.push(outside);
		await writeFile(join(outside, "secret.ts"), "secret\n");
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({
				decls: [decl("link.ts", 1), decl("../x.ts", 1), decl("a.ts", 1)],
			}),
			{},
			{ "link.ts": join(outside, "secret.ts") },
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.notes).toContain(
			"2 results dropped: 1 outside the head checkout, 1 invalid path",
		);
	});

	it("keeps the total exact and adds no note when nothing is dropped", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.total_exact).toBe(true);
		expect(page.notes.join(" ")).not.toContain("dropped");
	});

	it("caps backend results at 5000 with a note", async () => {
		const decls = Array.from({ length: 5001 }, (_, i) => decl(`f${i}.ts`, 1));
		const { env } = await setup({ "a.ts": "x\n" }, stub({ decls }), {
			excluded: () => true,
		});
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.total_exact).toBe(false);
		expect(page.notes).toContain("backend results capped at 5000");
		expect(page.notes).toContain("5000 results dropped: 5000 excluded");
	});

	it("returns tool_failed for a path error other than not found", async () => {
		const { env, repo } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("loop.ts", 1)] }),
		);
		await symlink(join(repo.dir, "loop.ts"), join(repo.dir, "loop.ts"));
		const r = await findSymbol(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({ error: "tool_failed" });
	});

	it("rejects when the signal aborts while checking paths", async () => {
		const controller = new AbortController();
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1), decl("a.ts", 2)] }),
			{
				excluded: () => {
					controller.abort();
					return false;
				},
			},
			{},
			{ signal: controller.signal },
		);
		await expect(
			findSymbol(env, { name: "target", ref: "head" }),
		).rejects.toThrow();
	});
});

describe("language coverage notes", () => {
	it("notes which languages are indexed when no language can be inferred", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ semanticLanguages: new Set(["ts", "py"]) },
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.precision).toBe("semantic");
		expect(page.notes.join(" ")).toContain("only py, ts are indexed");
	});

	it("adds no coverage note when the language is known", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ semanticLanguages: new Set(["ts"]) },
		);
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.ts" }),
		);
		expect(page.notes.join(" ")).not.toContain("indexed");
	});

	it("adds no coverage note when every language is served", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.notes.join(" ")).not.toContain("indexed");
	});

	it.each([
		["*.{ts,tsx}", "ts"],
		["src/*.{js,jsx,mjs}", "js"],
		["*.{ts,py}", undefined],
		["*.{ts,zig}", undefined],
		["*.{zig,c}", undefined],
		["*.ts", "ts"],
		["a.rs", "rust"],
		["Makefile", undefined],
	])("languageOf(%s) is %s", (input, expected) => {
		expect(languageOf(input)).toBe(expected);
	});
});

describe("unsupported extensions with a semantic language set", () => {
	const files = { "a.ts": "x\n", "A.java": "class target {}\n" };

	it.each([
		[
			"findSymbol",
			(env: SymbolEnv) =>
				findSymbol(env, { name: "target", ref: "head", glob: "*.java" }),
		],
		[
			"findReferences",
			(env: SymbolEnv) =>
				findReferences(env, { name: "target", ref: "head", glob: "*.java" }),
		],
		[
			"findReferences path",
			(env: SymbolEnv) =>
				findReferences(env, { name: "target", ref: "head", path: "A.java" }),
		],
		[
			"symbolsOverview",
			(env: SymbolEnv) => symbolsOverview(env, { path: "A.java", ref: "head" }),
		],
	])("%s goes lexical for an unknown extension", async (_label, call) => {
		const { env } = await setup(
			files,
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ semanticLanguages: new Set(["ts"]) },
		);
		const page = ok(await call(env));
		expect(page.precision).toBe("lexical");
		expect(page.notes.join(" ")).toContain("no symbol server for java");
	});

	it("goes lexical when a brace group includes an unsupported extension", async () => {
		const { env } = await setup(
			files,
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ semanticLanguages: new Set(["ts"]) },
		);
		const page = ok(
			await findSymbol(env, {
				name: "target",
				ref: "head",
				glob: "*.{ts,java}",
			}),
		);
		expect(page.precision).toBe("lexical");
	});

	it("goes lexical for find_references when the reference glob is unsupported but the path is supported", async () => {
		const { env } = await setup(
			files,
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ semanticLanguages: new Set(["ts"]) },
		);
		const page = ok(
			await findReferences(env, {
				name: "target",
				ref: "head",
				path: "a.ts",
				glob: "*.java",
			}),
		);
		expect(page.precision).toBe("lexical");
		expect(page.notes.join(" ")).toContain("no symbol server for java");
	});

	it("stays semantic with no glob or an extensionless glob", async () => {
		const { env } = await setup(
			files,
			stub({ decls: [decl("a.ts", 1)] }),
			{},
			{},
			{ semanticLanguages: new Set(["ts"]) },
		);
		const bare = ok(await findSymbol(env, { name: "target", ref: "head" }));
		const dir = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "src/**" }),
		);
		expect(bare.precision).toBe("semantic");
		expect(dir.precision).toBe("semantic");
	});
});

describe("ref validation", () => {
	it.each([
		[
			"findSymbol",
			(env: SymbolEnv, ref: never) => findSymbol(env, { name: "target", ref }),
		],
		[
			"findReferences",
			(env: SymbolEnv, ref: never) =>
				findReferences(env, { name: "target", ref }),
		],
		[
			"symbolsOverview",
			(env: SymbolEnv, ref: never) =>
				symbolsOverview(env, { path: "a.ts", ref }),
		],
	])("%s rejects a ref that is not base or head", async (_label, call) => {
		const { env } = await setup({ "a.ts": "x\n" }, stub());
		expect(await call(env, "main" as never)).toMatchObject({
			error: "bad_args",
		});
		expect(await call(env, undefined as never)).toMatchObject({
			error: "bad_args",
		});
	});
});

describe("capped declaration lists", () => {
	it("requires a path when the backend declaration list was capped", async () => {
		const decls = Array.from({ length: 5001 }, (_, i) =>
			i === 0 ? decl("a.ts", 1) : decl(`gone${i}.ts`, 1),
		);
		const { env, repo } = await setup({ "a.ts": "x\n" }, stub({ decls }));
		const backend = env.backend as ReturnType<typeof stub>;
		const r = await findReferences(env, { name: "target", ref: "head" });
		expect(r).toMatchObject({
			error: "bad_args",
			message: "too many declarations of target; pass path",
		});
		expect(backend.referenced).toEqual([]);
		const withPath = ok(
			await findReferences(env, { name: "target", ref: "head", path: "a.ts" }),
		);
		expect(withPath.precision).toBe("semantic");
		expect(repo.dir).toBeTruthy();
	});
});

describe("name validation", () => {
	it.each([
		["too long", "a".repeat(257)],
		["newline", "a\nb"],
		["control character", "a\x01b"],
		["tab", "a\tb"],
	])("rejects a %s name", async (_label, name) => {
		const { env } = await setup({ "a.ts": "x\n" }, stub());
		expect(await findSymbol(env, { name, ref: "head" })).toMatchObject({
			error: "bad_args",
		});
		expect(await findReferences(env, { name, ref: "head" })).toMatchObject({
			error: "bad_args",
		});
	});

	it("accepts a 256 character name", async () => {
		const { env } = await setup({ "a.ts": "x\n" }, stub());
		const r = await findSymbol(env, { name: "a".repeat(256), ref: "head" });
		expect("error" in r).toBe(false);
	});
});

describe("source extraction", () => {
	it("reads and splits each file once per call", async () => {
		const reads: string[] = [];
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1), decl("a.ts", 3)] }),
			{},
			{},
			{
				reader: {
					read: async (_ref, path) => {
						reads.push(path);
						return { kind: "text", text: "one\ntwo\nthree\n", bytes: 14 };
					},
				},
			},
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items.map((i) => i.source)).toEqual(["one", "three"]);
		expect(reads).toEqual(["a.ts"]);
	});

	it("truncates a source at 200 lines with a note", async () => {
		const text = `${Array.from({ length: 250 }, (_, i) => `l${i + 1}`).join("\n")}\n`;
		const { env } = await setup(
			{ "a.ts": text },
			stub({ decls: [decl("a.ts", 1, 250)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		const lines = page.items[0]?.source.split("\n") ?? [];
		expect(lines).toHaveLength(200);
		expect(lines.at(-1)).toBe("l200");
		expect(page.notes).toContain("source for a.ts:1 truncated to 200 lines");
	});

	it("notes a line past the end of the file", async () => {
		const { env } = await setup(
			{ "a.ts": "one\ntwo\n" },
			stub({ decls: [decl("a.ts", 9)] }),
		);
		const page = ok(await findSymbol(env, { name: "target", ref: "head" }));
		expect(page.items[0]?.source).toBe("");
		expect(page.notes).toContain("line 9 is past the end of a.ts (2 lines)");
	});
});

describe("lexical names with $ and new declaration forms", () => {
	const files = {
		"a.ts":
			"const $store = 1;\nconst store = 2;\nlet foo$ = 3;\nuse($store);\nfoo$bar();\n",
	};

	it("finds a $-prefixed declaration without matching the bare name", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(
			await findSymbol(env, { name: "$store", ref: "head", glob: "*.ts" }),
		);
		expect(page.items.map((i) => i.line)).toEqual([1]);
		const bare = ok(
			await findSymbol(env, { name: "store", ref: "head", glob: "*.ts" }),
		);
		expect(bare.items.map((i) => i.line)).toEqual([2]);
	});

	it("finds a name ending in $", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(
			await findSymbol(env, { name: "foo$", ref: "head", glob: "*.ts" }),
		);
		expect(page.items.map((i) => i.line)).toEqual([3]);
	});

	it("finds $ names as lexical references", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(await findReferences(env, { name: "$store", ref: "head" }));
		expect(page.items.map((i) => i.line)).toEqual([1, 4]);
		const trailing = ok(
			await findReferences(env, { name: "foo$", ref: "head" }),
		);
		expect(trailing.items.map((i) => i.line)).toEqual([3]);
	});

	it("lists enum, abstract class, let and var declarations", async () => {
		const { env } = await setup(
			{
				"a.ts":
					"export enum Color {}\nconst enum Dir {}\nabstract class Base {}\nexport abstract class Shape {}\nlet x = 1;\nvar y = 2;\n",
			},
			stub({ state: "unavailable" }),
		);
		const page = ok(await symbolsOverview(env, { path: "a.ts", ref: "head" }));
		expect(page.items.map((i) => i.name)).toEqual([
			"Color",
			"Dir",
			"Base",
			"Shape",
			"x",
			"y",
		]);
	});

	it("lists rust impl, mod and trait declarations", async () => {
		const { env } = await setup(
			{
				"lib.rs":
					"impl<T> Foo for Bar<T> {}\nmod util {}\npub trait Shape {}\nimpl Plain {}\n",
			},
			stub({ state: "unavailable" }),
		);
		const page = ok(
			await symbolsOverview(env, { path: "lib.rs", ref: "head" }),
		);
		expect(page.items.map((i) => i.name)).toEqual([
			"Foo",
			"util",
			"Shape",
			"Plain",
		]);
	});

	it("words the lexical reference note as candidates, not confirmed references", async () => {
		const { env } = await setup(files, stub({ state: "unavailable" }));
		const page = ok(await findReferences(env, { name: "store", ref: "head" }));
		expect(page.notes.join(" ")).toContain(
			"candidates, not confirmed references",
		);
	});

	it("labels word matches when the file type has no declaration patterns", async () => {
		const { env } = await setup(
			{ "a.zig": "pub fn target() void {}\n" },
			stub({ state: "unavailable" }),
		);
		const page = ok(
			await findSymbol(env, { name: "target", ref: "head", glob: "*.zig" }),
		);
		expect(page.notes.join(" ")).toContain("word matches");
	});
});

describe("glob expansion limits", () => {
	const wide = "{a,b,c,d,e,f,g,h}".repeat(4);

	it("returns bad_args when a glob expands to too many alternatives", async () => {
		const { env } = await setup(
			{ "a.ts": "x\n" },
			stub({ decls: [decl("a.ts", 1)] }),
		);
		const expected = {
			error: "bad_args",
			message: "glob expands to too many alternatives",
		};
		expect(
			await findSymbol(env, { name: "target", ref: "head", glob: wide }),
		).toEqual(expected);
		expect(
			await findReferences(env, { name: "target", ref: "head", glob: wide }),
		).toEqual(expected);
	});

	it("filters semantic results with a large brace glob", async () => {
		const { env } = await setup(
			{ "src/a.ts": "x\n", "lib/b.md": "x\n", "other/c.ts": "x\n" },
			stub({
				decls: [
					decl("src/a.ts", 1),
					decl("lib/b.md", 1),
					decl("other/c.ts", 1),
				],
			}),
		);
		const page = ok(
			await findSymbol(env, {
				name: "target",
				ref: "head",
				glob: "{src,lib,app,test,docs,scripts}/**/*.{ts,tsx,js,jsx,mjs,cjs,mts,cts,json,md,yml}",
			}),
		);
		expect(page.items.map((i) => i.path)).toEqual(["lib/b.md", "src/a.ts"]);
	});
});
