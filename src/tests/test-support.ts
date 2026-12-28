import type {
	InitializeRequest,
	NewSessionRequest,
	NewSessionResponse,
	PromptResponse,
	RequestPermissionRequest,
	SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type {
	ExtendedInitializeRequest,
	ExtendedNewSessionRequest,
} from "../acp-request-extensions.js";
import type { CursorAcpClient } from "../cursor-acp-client.js";
import type { CursorAcpAgent, SessionState } from "../cursor-acp-agent.js";
import type {
	CursorCliRunnerLike,
	CursorStreamEvent,
	RunPromptOptions,
} from "../cursor-cli-runner.js";
import type { CursorAuthClient } from "../auth.js";
import type { Logger } from "../utils.js";

export const noopLogger: Logger = {
	log() {},
	error() {},
};

/** Build an initialize request that may include client extension fields. */
export function initRequest(
	overrides: Partial<InitializeRequest> &
		Omit<ExtendedInitializeRequest, keyof InitializeRequest> = {},
): InitializeRequest {
	return {
		protocolVersion: 1,
		clientCapabilities: {},
		...overrides,
	} as InitializeRequest;
}

/** Build a newSession request that may include client extension fields. */
export function newSessionRequest(
	overrides: Partial<NewSessionRequest> &
		Omit<ExtendedNewSessionRequest, keyof NewSessionRequest> = {},
): NewSessionRequest {
	return {
		cwd: "/tmp/project",
		mcpServers: [],
		...overrides,
	} as NewSessionRequest;
}

export interface CursorAcpAgentTestAccess {
	sessions: Record<string, SessionState>;
	buildConfigOptions(session: SessionState): NewSessionResponse["configOptions"];
}

export function agentTestAccess(agent: CursorAcpAgent): CursorAcpAgentTestAccess {
	return agent as unknown as CursorAcpAgentTestAccess;
}

export function getSessionState(agent: CursorAcpAgent, sessionId: string): SessionState {
	const session = agentTestAccess(agent).sessions[sessionId];
	if (!session) {
		throw new Error(`Unknown session: ${sessionId}`);
	}
	return session;
}

export type TestAuthClient = CursorAuthClient;

export type TestCliRunner = CursorCliRunnerLike;

export type TestCursorAcpClient = CursorAcpClient & {
	updates: SessionNotification[];
	permissionCalls: RequestPermissionRequest[];
};

export type TestPromptResponse = PromptResponse;

export type LegacyPromptHandler = (
	promptText: string,
	options: Pick<RunPromptOptions, "backendSessionId" | "reviewPolicy" | "onEvent">,
) => Promise<{
	events: CursorStreamEvent[];
	resultEvent?: CursorStreamEvent;
	stderr: string;
	exitCode: number;
}>;
