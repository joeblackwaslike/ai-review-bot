import { main } from "./main.js";
import { redact } from "./redact.js";

const jobDir = process.argv[2];
if (!jobDir) {
	console.error("usage: job.mjs <jobDir>");
	process.exit(2);
}
main(jobDir).catch((error: unknown) => {
	console.error(
		redact(
			error instanceof Error ? (error.stack ?? error.message) : String(error),
		),
	);
	process.exit(1);
});
