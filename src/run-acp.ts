import { AgentSideConnection, ndJsonStream } from "@agentclientprotocol/sdk";
import { getAcpMaxMessageBytes, withLenientAgentRequests } from "./acp-wire-compat.js";
import { CursorAcpAgent } from "./cursor-acp-agent.js";
import { nodeToWebReadable, nodeToWebWritable } from "./utils.js";

/** Hard limit for the shutdown, in case a cancelled run does not end. */
const SHUTDOWN_DEADLINE_MS = 5_000;

export function runAcp(): void {
	const input = nodeToWebWritable(process.stdout);
	const output = nodeToWebReadable(process.stdin);
	const stream = withLenientAgentRequests(
		ndJsonStream(input, output, { maxMessageBytes: getAcpMaxMessageBytes() }),
	);
	let agent: CursorAcpAgent | undefined;
	const connection = new AgentSideConnection((client) => {
		agent = new CursorAcpAgent(client);
		return agent;
	}, stream);

	// A run that is not cancelled before exit stays active in the SDK store, so the next
	// prompt of its session has to expire it first.
	let shuttingDown = false;
	const shutdown = () => {
		if (shuttingDown) {
			return;
		}
		shuttingDown = true;
		setTimeout(() => process.exit(0), SHUTDOWN_DEADLINE_MS).unref();
		void (agent?.dispose() ?? Promise.resolve())
			.catch((error: unknown) => {
				console.error("[cursor-acp] Shutdown failed", error);
			})
			.finally(() => process.exit(0));
	};
	void connection.closed.then(shutdown);
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}
