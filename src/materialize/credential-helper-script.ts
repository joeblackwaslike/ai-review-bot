/**
 * Source of the git credential helper the local backend writes next to the bot gitconfig.
 * Git runs it as `helper <socket> get` and feeds it the credential request on stdin; it
 * relays the request to the watcher over the Unix socket and prints the reply. Any failure
 * ends with empty output, which git treats as "no credentials".
 */
export const CREDENTIAL_HELPER_SOURCE = `import net from "node:net";

const [socketPath, action] = process.argv.slice(2);
if (action !== "get" || !socketPath) process.exit(0);

const socket = net.connect(socketPath);
socket.setTimeout(10000, () => socket.destroy());
socket.on("error", () => process.exit(0));
socket.on("close", () => process.exit(0));
process.stdin.pipe(socket);
socket.pipe(process.stdout);
`;
