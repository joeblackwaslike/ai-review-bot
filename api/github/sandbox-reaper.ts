import type { VercelRequest, VercelResponse } from "@vercel/node";
import { createUpstashKv } from "../../src/feedback/kv.js";
import { createVercelSandboxClient } from "../../src/sandbox/client.js";
import { sandboxRoot } from "../../src/sandbox/sbx-state.js";
import { sweepRequest } from "../../src/sandbox/sweeper.js";

const IDLE_MS = 10 * 60_000;
const MAX_SESSION_AGE_MS = 24 * 60 * 60_000;

export default async function handler(req: VercelRequest, res: VercelResponse) {
	if (req.method !== "GET") {
		res.setHeader("Allow", "GET");
		res.status(405).json({ error: "Method Not Allowed" });
		return;
	}
	const { status, body } = await sweepRequest({
		authorization: req.headers.authorization,
		secret: process.env.CRON_SECRET,
		buildDeps: () => ({
			kv: createUpstashKv(),
			client: createVercelSandboxClient(),
			clock: Date.now,
			root: sandboxRoot(),
			idleMs: IDLE_MS,
			maxSessionAgeMs: MAX_SESSION_AGE_MS,
			emit: (event) => {
				console.log("sandbox event", event);
			},
		}),
	});
	res.status(status).json(body);
}
