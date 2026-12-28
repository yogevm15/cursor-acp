import {
	agent as createAgentApp,
	methods,
	ndJsonStream,
	type AgentApp,
	type AgentContext,
} from "@agentclientprotocol/sdk/unstable";
import { getAcpMaxMessageBytes, withLenientAgentRequests } from "./acp-wire-compat.js";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import { CursorAcpAgent, type CursorAcpAgentOptions } from "./cursor-acp-agent.js";
import { isObject, nodeToWebReadable, nodeToWebWritable } from "./utils.js";

/** Hard limit for the shutdown, in case a cancelled run does not end. */
const SHUTDOWN_DEADLINE_MS = 5_000;

function createCursorAcpClient(client: AgentContext): CursorAcpClient {
	return {
		sessionUpdate: (params) => client.notify(methods.client.session.update, params),
		authStatusUpdate: (params) => client.notify(methods.client.auth.statusUpdate, params),
		requestPermission: (params, signal) =>
			client.request(methods.client.session.requestPermission, params, {
				cancellationSignal: signal,
				stopWaitingOnCancel: true,
			}),
		createElicitation: (params, signal) =>
			client.request(methods.client.elicitation.create, params, {
				cancellationSignal: signal,
				stopWaitingOnCancel: true,
			}),
		completeElicitation: (params) => client.notify(methods.client.elicitation.complete, params),
		readTextFile: (params) => client.request(methods.client.fs.readTextFile, params),
		writeTextFile: (params) => client.request(methods.client.fs.writeTextFile, params),
		extMethod: (method, params) => client.request<Record<string, unknown>>(method, params),
		extNotification: (method, params) => client.notify(method, params),
	};
}

/**
 * Builds an ACP v1 `AgentApp` wired to one {@link CursorAcpAgent}. The agent sends its
 * updates to one client, so the app accepts one connection; create one app per connection.
 */
export function createCursorAcpApp(
	options: CursorAcpAgentOptions = {},
	onAgentCreated?: (agent: CursorAcpAgent) => void,
): AgentApp {
	let connected = false;
	let instance: CursorAcpAgent | undefined;
	const requireAgent = (client: AgentContext): CursorAcpAgent => {
		if (!instance) {
			instance = new CursorAcpAgent(createCursorAcpClient(client), options);
			onAgentCreated?.(instance);
		}
		return instance;
	};

	return createAgentApp({ name: "cursor-acp" })
		.onConnect(({ client }) => {
			if (connected) {
				throw new Error(
					"createCursorAcpApp supports one connection; create one app per connection",
				);
			}
			connected = true;
			requireAgent(client);
		})
		.onRequest(methods.agent.initialize, ({ params, client }) =>
			requireAgent(client).initialize(params),
		)
		.onRequest(methods.agent.authenticate, ({ params, client }) =>
			requireAgent(client).authenticate(params),
		)
		.onRequest(methods.agent.auth.status, ({ params, client }) =>
			requireAgent(client).authStatus(params),
		)
		.onRequest(methods.agent.logout, ({ params, client }) =>
			requireAgent(client).logout(params),
		)
		.onRequest(methods.agent.session.new, ({ params, client }) =>
			requireAgent(client).newSession(params),
		)
		.onRequest(methods.agent.session.load, ({ params, client }) =>
			requireAgent(client).loadSession(params),
		)
		.onRequest(methods.agent.session.resume, ({ params, client }) =>
			requireAgent(client).resumeSession(params),
		)
		.onRequest(methods.agent.session.fork, ({ params, client }) =>
			requireAgent(client).unstable_forkSession(params),
		)
		.onRequest(methods.agent.session.list, ({ params, client }) =>
			requireAgent(client).listSessions(params),
		)
		.onRequest(methods.agent.session.close, ({ params, client }) =>
			requireAgent(client).closeSession(params),
		)
		.onRequest(methods.agent.session.delete, ({ params, client }) =>
			requireAgent(client).deleteSession(params),
		)
		.onRequest(methods.agent.session.setTitle, ({ params, client }) =>
			requireAgent(client).setSessionTitle(params),
		)
		.onRequest(methods.agent.session.status, ({ params, client }) =>
			requireAgent(client).sessionStatus(params),
		)
		.onRequest(methods.agent.session.options, ({ params, client }) =>
			requireAgent(client).sessionOptions(params),
		)
		.onRequest(methods.agent.session.setMode, ({ params, client }) =>
			requireAgent(client).setSessionMode(params),
		)
		.onRequest(methods.agent.session.setConfigOption, ({ params, client }) =>
			requireAgent(client).setSessionConfigOption(params),
		)
		.onRequest(methods.agent.session.prompt, ({ params, client }) =>
			requireAgent(client).prompt(params),
		)
		.onNotification(methods.agent.session.cancel, ({ params, client }) =>
			requireAgent(client).cancel(params),
		)
		.onRequest("*", ({ method, params, client }) =>
			requireAgent(client).extMethod(method, isObject(params) ? params : {}),
		)
		.onNotification("*", ({ method, params, client }) =>
			requireAgent(client).extNotification(method, isObject(params) ? params : {}),
		);
}

export function runAcp(): void {
	const input = nodeToWebWritable(process.stdout);
	const output = nodeToWebReadable(process.stdin);
	const stream = withLenientAgentRequests(
		ndJsonStream(input, output, { maxMessageBytes: getAcpMaxMessageBytes() }),
	);
	let agent: CursorAcpAgent | undefined;
	const app = createCursorAcpApp({}, (created) => {
		agent = created;
	});
	const connection = app.connect(stream);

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
	process.stdout.on("error", shutdown);
	process.once("SIGTERM", shutdown);
	process.once("SIGINT", shutdown);
}
