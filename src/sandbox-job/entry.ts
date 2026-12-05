import { main } from "./main.js";

const jobDir = process.argv[2];
if (!jobDir) {
	console.error("usage: job.mjs <jobDir>");
	process.exit(2);
}
main(jobDir).catch((error: unknown) => {
	console.error(error);
	process.exit(1);
});
