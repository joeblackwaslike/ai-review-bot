import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { makeFixtureRepo } from "./fixture-repo.js";
import { gitShowReader } from "./git-show-reader.js";
import { lexicalDeclarations } from "./lexical-symbols.js";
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
		symbols: async () => opts.overview ?? [],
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

	it("uses lexical results on the base side even when the backend is ready", async () => {
		const { env } = await setup(files, stub({ decls: [decl("src/a.ts", 1)] }));
		const page = ok(
			await findSymbol(env, { name: "target", ref: "base", glob: "*.py" }),
		);
		expect(page.precision).toBe("lexical");
		expect(page.items.map((i) => i.path)).toEqual(["src/b.py"]);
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
