import type { PriceTable } from "../pricing.js";
import type { RepoOverrides } from "../repo-config/merge.js";
import type { AgentStageContext } from "../review.js";
import type { ToolSession } from "../reviewer-tools/checkout-env.js";

/** What the orchestrator knows when it builds the stage: every
 * `AgentStageContext` field that is data, with the live ones left out. */
export type AgentStageSource = Omit<
	AgentStageContext,
	"auth" | "openTools" | "toolSessions"
>;

type LiveField =
	| "auth"
	| "openTools"
	| "toolSessions"
	| "octokit"
	| "getKv"
	| "recordDiscards"
	| "repoNote";

type WireRepoOverrides = Omit<
	RepoOverrides,
	"disabledSkills" | "repoDisabledSkills"
> & { disabledSkills: string[]; repoDisabledSkills: string[] };

/** The JSON-only form of `AgentStageContext` that crosses into the sandbox.
 * Sets become arrays; `auth`, the tool opener and tool sessions are omitted
 * because the job supplies its own. `pricing` is the orchestrator's trusted
 * price snapshot, since the job has no price feed. */
export type AgentStageInput = Omit<
	AgentStageSource,
	"resolvedKeys" | "resolvedNowIds" | "repoOverrides"
> & {
	resolvedKeys: string[];
	resolvedNowIds: string[];
	repoOverrides?: WireRepoOverrides;
	pricing: PriceTable;
};

/** Converts a stage source to its wire form. Credentials, callbacks and live clients are dropped by name, so passing a full runtime context cannot leak them. */
export function toAgentStageInput(
	source: AgentStageSource,
	pricing: PriceTable,
): AgentStageInput {
	const {
		resolvedKeys,
		resolvedNowIds,
		repoOverrides,
		auth: _auth,
		openTools: _openTools,
		toolSessions: _toolSessions,
		octokit: _octokit,
		getKv: _getKv,
		recordDiscards: _recordDiscards,
		repoNote: _repoNote,
		...rest
	}: AgentStageSource & Partial<Record<LiveField, unknown>> = source;
	return {
		...rest,
		resolvedKeys: [...resolvedKeys],
		resolvedNowIds: [...resolvedNowIds],
		...(repoOverrides && {
			repoOverrides: {
				...repoOverrides,
				disabledSkills: [...repoOverrides.disabledSkills],
				repoDisabledSkills: [...repoOverrides.repoDisabledSkills],
			},
		}),
		pricing,
	};
}

/** What only the job can supply: where to collect tool sessions and how to open them. */
export interface StageBindings {
	toolSessions: ToolSession[];
	openTools?: AgentStageContext["openTools"];
}

/** Rebuilds a runnable stage context from its wire form. */
export function rebuildAgentStageContext(
	input: AgentStageInput,
	bindings: StageBindings,
): AgentStageContext {
	const { pricing: _pricing, repoOverrides, ...rest } = input;
	return {
		...rest,
		resolvedKeys: new Set(input.resolvedKeys),
		resolvedNowIds: new Set(input.resolvedNowIds),
		...(repoOverrides && {
			repoOverrides: {
				...repoOverrides,
				disabledSkills: new Set(repoOverrides.disabledSkills),
				repoDisabledSkills: new Set(repoOverrides.repoDisabledSkills),
			},
		}),
		toolSessions: bindings.toolSessions,
		...(bindings.openTools && { openTools: bindings.openTools }),
	};
}
