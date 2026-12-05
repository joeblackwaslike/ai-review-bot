import type { ReviewRunMessage } from "../scheduler.js";

function isBot(actor: { login: string; type: string }): boolean {
	return actor.type === "Bot" || actor.login.endsWith("[bot]");
}

/** Whether a PR may run in a sandbox that holds repo code: the sender has write
 * access, neither sender nor author is a bot, and the head lives in the base repo. */
export function isTrustedForSandbox(input: {
	sender?: ReviewRunMessage["sender"];
	author: { login: string; type: string };
	headRepoFullName: string;
	baseRepoFullName: string;
}): boolean {
	const { sender, author, headRepoFullName, baseRepoFullName } = input;
	if (!sender || isBot(sender) || isBot(author)) return false;
	if (sender.permission !== "admin" && sender.permission !== "write")
		return false;
	return headRepoFullName.toLowerCase() === baseRepoFullName.toLowerCase();
}
