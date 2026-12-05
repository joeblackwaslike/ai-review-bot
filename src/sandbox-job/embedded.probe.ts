import { getConfigTree } from "../config/load.js";
import { buildAgentSystemPrompt } from "../prompt.js";

console.log(
	JSON.stringify({
		minSeverity: getConfigTree().review.minSeverity,
		promptChars: buildAgentSystemPrompt("code-reviewer.md", "focus").length,
	}),
);
