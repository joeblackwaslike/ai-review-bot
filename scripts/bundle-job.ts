import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const ENTRY = resolve(import.meta.dirname, "../src/sandbox-job/entry.ts");
const FORBIDDEN = ["@vercel/sandbox", "octokit", "@octokit/*"];
const FORBIDDEN_IMPORT =
	/\bfrom\s*["'](?:@vercel\/sandbox|octokit|@octokit\/[^"']+)["']/;
const HASH_CHARS = 12;

const { values } = parseArgs({
	options: { outdir: { type: "string", default: "dist" } },
});

const build = await Bun.build({
	entrypoints: [ENTRY],
	target: "node",
	format: "esm",
	external: FORBIDDEN,
});
const [output] = build.outputs;
if (!build.success || !output) {
	console.error(build.logs.map(String).join("\n"));
	process.exit(1);
}

const source = await output.text();
if (FORBIDDEN_IMPORT.test(source)) {
	console.error(
		`the job bundle imports a package the sandbox must not hold: ${FORBIDDEN.join(", ")}`,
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
console.log(target);
