import type { ReviewRunMessage } from "../scheduler.js";

const TRUSTED_ASSOCIATIONS = new Set(["OWNER", "MEMBER", "COLLABORATOR"]);

function isRepoId(id: unknown): id is number {
	return typeof id === "number" && Number.isSafeInteger(id) && id > 0;
}

function isBot(actor: { login: string; type: string } | null | undefined) {
	if (typeof actor?.login !== "string" || typeof actor.type !== "string")
		return true;
	return actor.type === "Bot" || actor.login.toLowerCase().endsWith("[bot]");
}

/** Whether a PR may run in a sandbox that holds repo code: the sender has write
 * access, neither sender nor author is a bot, the author is an owner, member or
 * collaborator, and the head lives in the base repo (compared by id, so a
 * deleted fork, whose head repo id is null, is untrusted). Fails closed. */
export function isTrustedForSandbox(input: {
	sender?: ReviewRunMessage["sender"] | undefined;
	author: { login: string; type: string };
	authorAssociation?: string | undefined;
	headRepoId: number | null;
	baseRepoId: number;
}): boolean {
	const { sender, author, authorAssociation, headRepoId, baseRepoId } = input;
	if (!sender || isBot(sender) || isBot(author)) return false;
	if (sender.permission !== "admin" && sender.permission !== "write")
		return false;
	if (!authorAssociation || !TRUSTED_ASSOCIATIONS.has(authorAssociation))
		return false;
	return (
		isRepoId(headRepoId) && isRepoId(baseRepoId) && headRepoId === baseRepoId
	);
}
