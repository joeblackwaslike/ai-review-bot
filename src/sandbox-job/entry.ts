import { main } from "./main.js";
import { redact } from "./redact.js";

const jobDir = process.argv[2];
const trustedRoot = process.argv[3];
if (!jobDir || !trustedRoot) {
	console.error("usage: job.mjs <jobDir> <root>");
	process.exit(2);
}
main(jobDir, trustedRoot).catch((error: unknown) => {
	console.error(
		redact(
			error instanceof Error ? (error.stack ?? error.message) : String(error),
		),
	);
	process.exit(1);
});
