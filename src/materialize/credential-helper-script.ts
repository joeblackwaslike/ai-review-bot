/**
 * Source of the git credential helper the local backend writes next to the bot gitconfig.
 * Git runs it as `helper <socket> get` and feeds it the credential request on stdin; it
 * relays the request to the watcher over the Unix socket, prefixed with the run's nonce
 * from its environment, and prints the reply. A failure
 * writes one line to stderr, which git shows in its own error, and exits 0 with no output,
 * which git treats as "no credentials".
 */
export const CREDENTIAL_HELPER_SOURCE = `import net from "node:net";

const [socketPath, action] = process.argv.slice(2);
if (action !== "get" || !socketPath) process.exit(0);

const fail = (reason) => {
  process.stderr.write("git-credential-helper: " + reason + " (" + socketPath + ")\\n");
  process.exit(0);
};
const socket = net.connect(socketPath);
socket.write("ai-review-nonce=" + (process.env.AI_REVIEW_GIT_NONCE ?? "") + "\\n");
socket.setTimeout(10000, () => fail("the watcher did not answer in time"));
socket.on("error", (err) => fail(err.code ?? err.message));
socket.on("close", () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
`;
