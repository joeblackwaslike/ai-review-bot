import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import { parseArgs } from "node:util";
import { filesUnder } from "./files-under.js";
import {
	FORBIDDEN_EXTERNALS,
	FORBIDDEN_PACKAGES,
	forbiddenImports,
} from "./forbidden-imports.js";

const REPO = resolve(import.meta.dirname, "..");
const DEFAULT_ENTRY = join(REPO, "src/sandbox-job/entry.ts");
const EMBEDDED_MODULE = /src[\\/]embedded-files\.ts$/;
const HASH_CHARS = 12;

const { values } = parseArgs({
	options: {
		outdir: { type: "string", default: "dist" },
		entry: { type: "string", default: DEFAULT_ENTRY },
	},
});

async function embeddedFiles(): Promise<Record<string, string>> {
	const paths = [
		join(REPO, ".ai-review.yaml"),
		...(await filesUnder(join(REPO, "skills"))),
	];
	const entries = await Promise.all(
		paths.map(
			async (p) =>
				[
					relative(REPO, p).split("\\").join("/"),
					await readFile(p, "utf8"),
				] as const,
		),
	);
	return Object.fromEntries(entries);
}

const embeddedSource = `const embedded = ${JSON.stringify(await embeddedFiles())};
export function embeddedText(key) {
	return embedded[key];
}
`;

const build = await Bun.build({
	entrypoints: [resolve(values.entry ?? DEFAULT_ENTRY)],
	plugins: [
		{
			name: "embed-repo-files",
			setup(builder) {
				builder.onLoad({ filter: EMBEDDED_MODULE }, () => ({
					contents: embeddedSource,
					loader: "js",
				}));
			},
		},
	],
	target: "node",
	format: "esm",
	external: FORBIDDEN_EXTERNALS,
});
const [output] = build.outputs;
if (!build.success || !output) {
	console.error(build.logs.map(String).join("\n"));
	process.exit(1);
}

const source = await output.text();
if (forbiddenImports(source).length > 0) {
	console.error(
		`the job bundle imports a package the sandbox must not hold: ${FORBIDDEN_PACKAGES.join(", ")}`,
	);
	process.exit(1);
}

const hash = createHash("sha256")
	.update(source)
	.digest("hex")
	.slice(0, HASH_CHARS);
const outdir = resolve(values.outdir ?? "dist");
const target = join(outdir, `job-${hash}.mjs`);
await mkdir(outdir, { recursive: true });
await writeFile(target, source);
const STALE = /^job-[0-9a-f]{12}\.mjs$/;
for (const name of await readdir(outdir)) {
	if (STALE.test(name) && name !== `job-${hash}.mjs`) {
		await rm(join(outdir, name));
	}
}
console.log(target);
