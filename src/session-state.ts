import type {
	NewSessionRequest,
	PromptResponse,
	SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type { AssistantReply } from "./assistant-reply.js";
import type { TokenCounts } from "./context-usage.js";
import type { ChatCost, CursorPromptRun, RunPromptOptions } from "./cursor-runner.js";
import { PENDING_AGENT_PREFIX } from "./cursor-sdk-runner.js";
import { withCliModelParameters } from "./model-id.js";
import type { CursorModelDescriptor } from "./model-types.js";
import type { SessionSettings } from "./session-defaults.js";
import { recordSessionMeta } from "./session-storage.js";
import { DEFAULT_MODE_ID, type SessionModeId } from "./settings.js";
import type { CustomSkill } from "./skills.js";
import type { CustomSlashCommand } from "./slash-commands.js";
import type { SubagentTracker } from "./subagents.js";
import { type Logger, unreachable } from "./utils.js";

/** A user message. `text` goes to Cursor; `historyText` is what the user typed. */
export interface UserMessage {
	text: string;
	historyText: string;
	images?: RunPromptOptions["images"];
}

/** A message sent into a running turn. */
export interface SteeredMessage {
	message: UserMessage;
	/**
	 * `pending` while the SDK steer call runs, `delivered` when the running Cursor run took
	 * the message, `run` when the message needs a run of its own, and `taken` when it got one.
	 */
	state: "pending" | "delivered" | "run" | "taken";
	/** Settles when the SDK steer call has an outcome. */
	settled?: Promise<void>;
}

/**
 * One `session/prompt` turn. A message sent into the turn joins the running Cursor run
 * when the SDK can steer it. Otherwise it gets a run of its own before the turn ends.
 */
export interface PromptTurn {
	reply: AssistantReply;
	/** Messages sent into the turn, in the order they arrived. */
	steered: SteeredMessage[];
	/** Set when the turn runs no more messages; a message sent then waits for the next turn. */
	closed: boolean;
	/** Aborted by `session/cancel` and when the session is closed. */
	signal: AbortSignal;
	cancel: () => void;
	/** Whether any run of the turn has called a tool. */
	toolsRan: boolean;
	/** Later parts of the turn's history. They wait for `startHistory`. */
	historyWrites: Promise<void>;
	/** Called when the message that started the turn is in the history. */
	startHistory: () => void;
	/** Settles when the turn has ended. */
	done: Promise<PromptResponse>;
}

export interface SessionState {
	sessionId: string;
	cwd: string;
	/** `cwd`, the client's additional directories, and projects found under `cwd`. */
	workspaceRoots: string[];
	mcpServers?: NewSessionRequest["mcpServers"];
	modeId: SessionModeId;
	modelId?: string;
	configuredModelId?: string;
	thinkingLevel?: string;
	configuredThinkingLevel?: string;
	fastValue?: string;
	configuredFastValue?: string;
	contextValue?: string;
	configuredContextValue?: string;
	/** What `session/new` asked for. It wins over the values that a CLI model ID stands for. */
	requestedSettings?: SessionSettings;
	/** Estimated tokens in the context window after the last completed turn. */
	contextTokensUsed?: number;
	/**
	 * Tokens of every model call since the session was opened, also of failed runs. The SDK
	 * does not report the calls of subagents, so these are not in the count.
	 */
	tokensUsed?: TokenCounts;
	/** The current Cursor run. It keeps its review policy when the mode changes. */
	activeRun?: Pick<CursorPromptRun, "cancel" | "steer"> & Pick<RunPromptOptions, "reviewPolicy">;
	/** The current `session/prompt` turn, from its first moment, including all of its runs. */
	activeTurn?: PromptTurn;
	/** Set by `session/delete`, so that a run that ends later does not create the file again. */
	deleted?: boolean;
	/** Incremented by `session/cancel`, so queued follow-up prompts know they were cancelled. */
	cancelGeneration: number;
	/** Present only when the client advertised `subagents`. */
	subagents?: SubagentTracker;
	backendSessionId?: string;
	/** Earlier visible history for a session whose Cursor agent does not have it. */
	historyPromptPrefix?: string;
	/** Every backend chat of the session; the session cost is the sum of their costs. */
	costChatIds: Set<string>;
	/** Last cost that the backend reported for each backend chat. */
	chatCosts: Map<string, ChatCost>;
	/** Last session cost sent to the client. */
	cost?: ChatCost;
	/** Serializes cost reads for the session. */
	costRefresh?: Promise<void>;
	/** Aborts any pending delayed cost refresh when a newer turn finishes or session closes. */
	costRefreshAbort?: AbortController;
	/** Active compaction entity ID when Cursor compacts context. */
	activeCompactionId?: string;
	/** Explicit title set via `session/set_title`. */
	title?: string;
	customSlashCommands: CustomSlashCommand[];
	customSkills: CustomSkill[];
	configMutationPromise?: Promise<void>;
	notificationsReady: boolean;
	pendingNotifications: SessionNotification[];
	/** Holds only Auto until the models could be listed. */
	modelCatalog: CursorModelDescriptor[];
}

export function createSessionState(
	base: Pick<SessionState, "sessionId" | "cwd" | "workspaceRoots">,
	settings: SessionSettings,
): SessionState {
	return {
		...base,
		modeId: settings.modeId ?? DEFAULT_MODE_ID,
		modelId: settings.modelId,
		configuredModelId: settings.modelId,
		configuredThinkingLevel: settings.thinkingLevel,
		configuredFastValue: settings.fastValue,
		configuredContextValue: settings.contextValue,
		cancelGeneration: 0,
		customSlashCommands: [],
		customSkills: [],
		notificationsReady: false,
		pendingNotifications: [],
		costChatIds: new Set(),
		chatCosts: new Map(),
		modelCatalog: withCliModelParameters([]),
	};
}

/** The settings to save or copy: what the user chose, or else what the model uses. */
export function sessionSettings(session: SessionState): SessionSettings {
	return {
		modeId: session.modeId,
		modelId: session.configuredModelId ?? session.modelId,
		thinkingLevel: session.configuredThinkingLevel ?? session.thinkingLevel,
		fastValue: session.configuredFastValue ?? session.fastValue,
		contextValue: session.configuredContextValue ?? session.contextValue,
	};
}

/** True while a turn runs, also between its Cursor runs. */
export function isBusy(session: SessionState): boolean {
	return Boolean(session.activeTurn || session.activeRun);
}

/**
 * Saved in place of an agent that has not received the earlier history, so that this history
 * is sent again after a restart. It also replaces the ID of an earlier agent in the file.
 */
const AGENT_WITHOUT_HISTORY_ID = `${PENDING_AGENT_PREFIX}history`;

/** The ID of the Cursor agent to copy, unless the agent has not received the earlier history. */
export function reusableAgentId(session: SessionState): string | undefined {
	return session.historyPromptPrefix ? undefined : session.backendSessionId;
}

export async function persistSessionMeta(session: SessionState): Promise<void> {
	if (session.deleted) {
		return;
	}
	await recordSessionMeta(session.cwd, session.sessionId, {
		backendSessionId: session.historyPromptPrefix
			? AGENT_WITHOUT_HISTORY_ID
			: session.backendSessionId,
		...sessionSettings(session),
		...(session.title !== undefined ? { title: session.title } : {}),
	});
}

/** What a prompt and a summarization both tell the runner about the session. */
export function runnerSessionOptions(session: SessionState) {
	return {
		workspace: session.cwd,
		workspaceRoots: session.workspaceRoots,
		modelId: session.modelId,
		modelCatalog: session.modelCatalog,
		thinkingLevel: session.thinkingLevel,
		fastValue: session.fastValue,
		contextValue: session.contextValue,
		mcpServers: session.mcpServers,
	};
}

export function modeToRunnerOptions(
	session: SessionState,
	logger: Logger,
): {
	modeId?: "plan" | "ask";
	reviewPolicy: "auto-review" | "run-everything";
} {
	switch (session.modeId) {
		case "plan":
			return { modeId: "plan", reviewPolicy: "auto-review" };
		case "ask":
			return { modeId: "ask", reviewPolicy: "auto-review" };
		case "yolo":
			return { reviewPolicy: "run-everything" };
		case "auto-review":
			return { reviewPolicy: "auto-review" };
		case "default":
			return { reviewPolicy: "auto-review" };
		default:
			unreachable(session.modeId, logger);
	}
}
