import { z } from "zod";

const MAX_TEXT = 65_536;
const MAX_COMMENTS = 200;
const position = z.number().int().positive();

export const storedSubmissionSchema = z.object({
	owner: z.string().min(1).max(200),
	repo: z.string().min(1).max(200),
	pullNumber: position,
	headSha: z.string().min(1).max(64),
	event: z.literal("COMMENT"),
	body: z.string().max(MAX_TEXT),
	comments: z
		.array(
			z.object({
				path: z.string().max(4096),
				body: z.string().max(MAX_TEXT),
				line: position,
				side: z.literal("RIGHT"),
				start_line: position.optional(),
				start_side: z.literal("RIGHT").optional(),
			}),
		)
		.max(MAX_COMMENTS),
	checkRun: z.record(z.string(), z.unknown()).nullable(),
	metadata: z.record(z.string(), z.unknown()),
});

export type StoredSubmission = z.infer<typeof storedSubmissionSchema>;
