import { z } from "zod";

export const storedSubmissionSchema = z.object({
	owner: z.string(),
	repo: z.string(),
	pullNumber: z.number(),
	headSha: z.string(),
	event: z.literal("COMMENT"),
	body: z.string(),
	comments: z.array(
		z.object({
			path: z.string(),
			body: z.string(),
			line: z.number(),
			side: z.literal("RIGHT"),
			start_line: z.number().optional(),
			start_side: z.literal("RIGHT").optional(),
		}),
	),
	checkRun: z.record(z.string(), z.unknown()).nullable(),
	metadata: z.record(z.string(), z.unknown()),
});

export type StoredSubmission = z.infer<typeof storedSubmissionSchema>;
