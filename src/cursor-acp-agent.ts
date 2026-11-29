import {
	AuthenticateRequest,
	AuthStatusRequest,
	AuthStatusResponse,
	AvailableCommand,
	CancelNotification,
	ClientCapabilities,
	CloseSessionRequest,
	CloseSessionResponse,
	DeleteSessionRequest,
	DeleteSessionResponse,
	ForkSessionRequest,
	ForkSessionResponse,
	InitialSessionConfigOption,
	InitializeRequest,
	InitializeResponse,
	ListSessionsRequest,
	ListSessionsResponse,
	LogoutRequest,
	LogoutResponse,
	NewSessionRequest,
	NewSessionResponse,
	PromptRequest,
	PromptResponse,
	ReadTextFileRequest,
	ReadTextFileResponse,
	RequestError,
	RequestPermissionRequest,
	RequestPermissionResponse,
	ResumeSessionRequest,
	ResumeSessionResponse,
	SessionConfigOption,
	SessionNotification,
	SessionOptionsRequest,
	SessionOptionsResponse,
	SessionStatusRequest,
	SessionStatusResponse,
	SetSessionConfigOptionRequest,
	SetSessionConfigOptionResponse,
	SetSessionModeRequest,
	SetSessionModeResponse,
	SetSessionTitleRequest,
	SetSessionTitleResponse,
	ToolCallContent,
	Usage,
	WriteTextFileRequest,
	WriteTextFileResponse,
} from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import packageJson from "../package.json" with { type: "json" };
import {
	ExtendedInitializeRequest,
	looseSessionDefaults,
	type LooseSessionDefaults,
} from "./acp-request-extensions.js";
import { AssistantReply } from "./assistant-reply.js";
import { CursorAuth, CursorAuthClient } from "./auth.js";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import {
	addAcpUsage,
	estimateContextTokens,
	modelCallContextTokensFromEvent,
	toAcpUsage,
	turnUsageFromEvent,
} from "./context-usage.js";
import {
	CachedToolUse,
	mapCursorEventToAcp,
	RejectedToolCall,
	terminalOutputMode,
} from "./cursor-event-mapper.js";
import {
	CreateNativeSessionOptions,
	CursorNativeAcpClient,
	NativeModeId,
	NativeSessionBackend,
	NativeSessionCallbacks,
} from "./cursor-native-acp-client.js";
import type {
	ChatCost,
	CursorPromptRun,
	CursorRunner,
	CursorStreamEvent,
	RunPromptOptions,
	RunPromptResult,
} from "./cursor-runner.js";
import { CursorSdkRunner } from "./cursor-sdk-runner.js";
import type {
	ExtendedNewSessionResponse,
	ExtendedResumeSessionResponse,
	LegacySessionModels,
	LegacySetSessionModelRequest,
	LegacySetSessionModelResponse,
} from "./legacy-session-models.js";
import {
	applyContextValue,
	applyFastValue,
	applyThinkingValue,
	CONTEXT_PARAM_ID,
	contextWindowTokens,
	FAST_PARAM_ID,
	findParameterModelInCatalog,
	formatFastParameterOptionName,
	getContextParameterForModel,
	getFastParameterForModel,
	getThinkingParameterForModel,
	inferContextValueFromModelId,
	inferFastValueFromModelId,
	inferThinkingValueFromModelId,
	isValidContextValue,
	isValidFastValue,
	isValidThinkingLevel,
	mergeModelCatalogs,
	modelRequiresMaxMode,
	normalizeModelId,
	parameterValueRequiresMaxMode,
	resolveDefaultContextValue,
	resolveDefaultFastValue,
	resolveDefaultThinkingLevel,
	resolveModelId,
	THINKING_PARAM_ID,
	withCliModelParameters,
	withMaxModeLabel,
} from "./model-id.js";
import {
	parseLeadingSlashCommand,
	promptToCursorImages,
	promptToCursorText,
} from "./prompt-conversion.js";
import {
	CustomSlashCommand,
	CursorModelDescriptor,
	handleSlashCommand,
	isBuiltInSlashCommand,
	loadCustomSlashCommands,
	mergeAvailableSlashCommands,
	normalizeSlashCommandName,
	resolveCustomSlashCommandPrompt,
	resolveSkillSlashCommandPrompt,
} from "./slash-commands.js";
import { CustomSkill, loadCustomSkills, nestedWorkspaceSkillsPrompt } from "./skills.js";
import { adapterVersion } from "./version.js";
import { resolveWorkspaceRoots } from "./workspace-roots.js";
import { SubagentTracker } from "./subagents.js";
import {
	AgentSessionModeId,
	availableModes,
	DEFAULT_MODE_ID,
	getEnvDefaultContext,
	getEnvDefaultMode,
	getEnvDefaultModel,
	getEnvDefaultThinking,
	isAgentSessionMode,
	isSteeringEnabled,
	normalizeModeId,
	SessionModeId,
} from "./settings.js";
import {
	buildHistoryPromptPrefix,
	copySessionHistory,
	deleteSessionFile,
	findHistoryForkPoint,
	findSessionFile,
	getCursorAcpConfigDir,
	listSessions,
	readSessionMeta,
	recordAssistantMessage,
	recordSessionMeta,
	recordSessionTitle,
	recordUserMessage,
	replaySessionHistory,
	sanitizeSessionTitle,
	sessionFilePath,
} from "./session-storage.js";
import {
	appendAssistantTextFromNativeChunk,
	recordTurnArtifactsFromNativeSessionUpdate,
	type TurnArtifact,
} from "./native-assistant-stream.js";
import { errorMessage, isObject, Logger, unreachable } from "./utils.js";
import {
	continuationPrompt,
	CursorRunError,
	describeCursorFailure,
	failureFromResultEvent,
	failureFromThrown,
} from "./cursor-run-failure.js";
import * as fs from "node:fs";
import * as path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

/** Delay before each automatic retry of a rate-limited or interrupted Cursor run. */
const DEFAULT_PROMPT_RETRY_DELAYS_MS = Array.from({ length: 30 }, () => 1_000);
/** Cursor reports cost some seconds after a turn ends, so the cost is read again later. */
const DEFAULT_COST_REFRESH_DELAYS_MS = [0, 10_000, 30_000];
/** How long a successful login check is kept, so a prompt does not wait for it each time. */
const LOGIN_CHECK_TTL_MS = 5 * 60_000;
/** The SDK settles steer calls when its run ends; this only limits a wait that does not end. */
const STEER_SETTLE_TIMEOUT_MS = 5_000;
/** How long the adapter waits for cancelled runs to end before the process exits. */
const SHUTDOWN_TIMEOUT_MS = 3_000;

function markdownEscape(text: string): string {
	let fence = "```";
	for (const [m] of text.matchAll(/^```+/gm)) {
		while (m.length >= fence.length) {
			fence += "`";
		}
	}
	return `${fence}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

function plainTextContent(text: string): ToolCallContent[] {
	return [
		{
			type: "content",
			content: {
				type: "text",
				text,
			},
		},
	];
}

type ToolSessionUpdate = Extract<
	SessionNotification["update"],
	{ sessionUpdate: "tool_call" } | { sessionUpdate: "tool_call_update" }
>;

type ExecuteToolUpdate = ToolSessionUpdate & {
	rawInput?: { command?: string; description?: string };
	rawOutput?: string;
	_meta?: {
		terminal_info?: { cwd?: string };
		terminal_output?: unknown;
		terminal_exit?: unknown;
		[key: string]: unknown;
	};
};

function summarizeExecuteToolCall(update: ExecuteToolUpdate): ToolCallContent[] | undefined {
	const rawInput = update.rawInput;
	if (!rawInput || typeof rawInput !== "object") {
		return undefined;
	}
	const command = typeof rawInput.command === "string" ? rawInput.command : "";
	if (!command) {
		return undefined;
	}
	const description = typeof rawInput.description === "string" ? rawInput.description : "";
	const cwd = update._meta?.terminal_info?.cwd;
	const lines: string[] = [];
	if (description) {
		lines.push(description, "");
	}
	lines.push("```sh", command, "```");
	if (typeof cwd === "string" && cwd.length > 0) {
		lines.push("", `Current directory:`, cwd);
	}
	return plainTextContent(lines.join("\n"));
}

function summarizeExecuteToolResult(update: ExecuteToolUpdate): ToolCallContent[] | undefined {
	const rawOutput = update.rawOutput;
	if (typeof rawOutput === "string") {
		return plainTextContent(markdownEscape(rawOutput || "Command completed with no output."));
	}
	return undefined;
}

function normalizeNativeToolUpdateForClient(
	update: SessionNotification["update"],
	clientCapabilities?: ClientCapabilities,
): SessionNotification["update"] {
	const supportsTerminalOutput = clientCapabilities?._meta?.["terminal_output"] === true;
	if (update.sessionUpdate !== "tool_call" && update.sessionUpdate !== "tool_call_update") {
		return update;
	}
	const toolUpdate = update as ExecuteToolUpdate;
	const rawInput = toolUpdate.rawInput;
	const command =
		rawInput && typeof rawInput === "object" && typeof rawInput.command === "string"
			? rawInput.command
			: "";
	const hasTerminalMeta = Boolean(
		toolUpdate._meta?.terminal_info ||
		toolUpdate._meta?.terminal_output ||
		toolUpdate._meta?.terminal_exit,
	);
	const looksLikeShellTool =
		command.length > 0 ||
		hasTerminalMeta ||
		(update.kind === "execute" && !supportsTerminalOutput);
	if (!looksLikeShellTool) {
		return update;
	}

	const next: ExecuteToolUpdate = { ...toolUpdate };
	if (update.sessionUpdate === "tool_call") {
		const content = summarizeExecuteToolCall(next);
		if (content) {
			next.content = content;
		}
		const command = typeof next.rawInput?.command === "string" ? next.rawInput.command : "";
		if (command) {
			next.title = command;
		}
	} else {
		const hasOnlyTerminalContent =
			Array.isArray(next.content) &&
			next.content.length > 0 &&
			next.content.every((item) => item.type === "terminal");
		if (hasOnlyTerminalContent || !Array.isArray(next.content) || next.content.length === 0) {
			const content = summarizeExecuteToolResult(next);
			if (content) {
				next.content = content;
			}
		}
	}

	if (next._meta && typeof next._meta === "object") {
		const meta = { ...next._meta };
		delete meta.terminal_info;
		delete meta.terminal_output;
		delete meta.terminal_exit;
		next._meta = meta;
	}

	return next as SessionNotification["update"];
}

function normalizePermissionToolCallTitle(
	toolCall: RequestPermissionRequest["toolCall"],
): RequestPermissionRequest["toolCall"] {
	const rawInput = toolCall.rawInput;
	const command =
		isObject(rawInput) && typeof rawInput.command === "string" ? rawInput.command : "";

	return command ? { ...toolCall, title: command } : toolCall;
}

function appendDebugLog(label: string, value: unknown): void {
	if (process.env.CURSOR_ACP_DEBUG_LOG !== "1") {
		return;
	}
	try {
		const dir = path.join(getCursorAcpConfigDir(), "logs");
		fs.mkdirSync(dir, { recursive: true });
		const file = path.join(dir, "debug.log");
		const line = `[${new Date().toISOString()}] ${label} ${JSON.stringify(value)}\n`;
		fs.appendFileSync(file, line, "utf-8");
	} catch {}
}

function pickNormalizedModeId(...candidates: unknown[]): SessionModeId | undefined {
	for (const candidate of candidates) {
		if (typeof candidate !== "string") {
			continue;
		}
		const normalized = normalizeModeId(candidate.trim());
		if (normalized) {
			return normalized;
		}
	}
	return undefined;
}

function pickNormalizedModelId(...candidates: unknown[]): string | undefined {
	for (const candidate of candidates) {
		if (typeof candidate !== "string") {
			continue;
		}
		const trimmed = normalizeModelId(candidate);
		if (trimmed.length > 0) {
			return trimmed;
		}
	}
	return undefined;
}

function modeCandidatesFrom(raw: LooseSessionDefaults): unknown[] {
	return [
		raw.modeId,
		raw.mode_id,
		raw.mode,
		raw.defaultModeId,
		raw.default_mode,
		raw.defaultConfigOptions?.mode,
		raw.default_config_options?.mode,
		raw._meta?.modeId,
		raw._meta?.mode_id,
		raw._meta?.mode,
		raw._meta?.defaultModeId,
		raw._meta?.default_mode,
		raw._meta?.defaultConfigOptions?.mode,
		raw._meta?.default_config_options?.mode,
		raw.cursor?.modeId,
		raw.cursor?.mode_id,
		raw.cursor?.mode,
		raw.cursor?.defaultModeId,
		raw.cursor?.default_mode,
		raw.cursor?.defaultConfigOptions?.mode,
		raw.cursor?.default_config_options?.mode,
		raw._meta?.cursor?.modeId,
		raw._meta?.cursor?.mode_id,
		raw._meta?.cursor?.mode,
		raw._meta?.cursor?.defaultModeId,
		raw._meta?.cursor?.default_mode,
		raw._meta?.cursor?.defaultConfigOptions?.mode,
		raw._meta?.cursor?.default_config_options?.mode,
	];
}

function modelCandidatesFrom(raw: LooseSessionDefaults): unknown[] {
	return [
		raw.modelId,
		raw.model_id,
		raw.model,
		raw.defaultModelId,
		raw.default_model,
		raw.defaultConfigOptions?.model,
		raw.default_config_options?.model,
		raw._meta?.modelId,
		raw._meta?.model_id,
		raw._meta?.model,
		raw._meta?.defaultModelId,
		raw._meta?.default_model,
		raw._meta?.defaultConfigOptions?.model,
		raw._meta?.default_config_options?.model,
		raw.cursor?.modelId,
		raw.cursor?.model_id,
		raw.cursor?.model,
		raw.cursor?.defaultModelId,
		raw.cursor?.default_model,
		raw.cursor?.defaultConfigOptions?.model,
		raw.cursor?.default_config_options?.model,
		raw._meta?.cursor?.modelId,
		raw._meta?.cursor?.model_id,
		raw._meta?.cursor?.model,
		raw._meta?.cursor?.defaultModelId,
		raw._meta?.cursor?.default_model,
		raw._meta?.cursor?.defaultConfigOptions?.model,
		raw._meta?.cursor?.default_config_options?.model,
	];
}

function pickParameterValue(...candidates: unknown[]): string | undefined {
	for (const candidate of candidates) {
		if (typeof candidate === "boolean") {
			return String(candidate);
		}
		if (typeof candidate !== "string") {
			continue;
		}
		const trimmed = candidate.trim();
		if (trimmed.length > 0) {
			return trimmed;
		}
	}
	return undefined;
}

function thinkingCandidatesFrom(raw: LooseSessionDefaults): unknown[] {
	return [
		raw.thinkingLevel,
		raw.thinking_level,
		raw.thinking,
		raw.defaultThinkingLevel,
		raw.default_thinking_level,
		raw.defaultThinking,
		raw.default_thinking,
		raw.defaultConfigOptions?.thinking,
		raw.default_config_options?.thinking,
		raw._meta?.thinkingLevel,
		raw._meta?.thinking_level,
		raw._meta?.thinking,
		raw._meta?.defaultThinkingLevel,
		raw._meta?.default_thinking_level,
		raw._meta?.defaultThinking,
		raw._meta?.default_thinking,
		raw._meta?.defaultConfigOptions?.thinking,
		raw._meta?.default_config_options?.thinking,
		raw.cursor?.thinkingLevel,
		raw.cursor?.thinking_level,
		raw.cursor?.thinking,
		raw.cursor?.defaultThinkingLevel,
		raw.cursor?.default_thinking_level,
		raw.cursor?.defaultThinking,
		raw.cursor?.default_thinking,
		raw.cursor?.defaultConfigOptions?.thinking,
		raw.cursor?.default_config_options?.thinking,
		raw._meta?.cursor?.thinkingLevel,
		raw._meta?.cursor?.thinking_level,
		raw._meta?.cursor?.thinking,
		raw._meta?.cursor?.defaultThinkingLevel,
		raw._meta?.cursor?.default_thinking_level,
		raw._meta?.cursor?.defaultThinking,
		raw._meta?.cursor?.default_thinking,
		raw._meta?.cursor?.defaultConfigOptions?.thinking,
		raw._meta?.cursor?.default_config_options?.thinking,
	];
}

function fastCandidatesFrom(raw: LooseSessionDefaults): unknown[] {
	return [
		raw.fast,
		raw.defaultFast,
		raw.default_fast,
		raw.defaultConfigOptions?.fast,
		raw.default_config_options?.fast,
		raw._meta?.fast,
		raw._meta?.defaultFast,
		raw._meta?.default_fast,
		raw._meta?.defaultConfigOptions?.fast,
		raw._meta?.default_config_options?.fast,
		raw.cursor?.fast,
		raw.cursor?.defaultFast,
		raw.cursor?.default_fast,
		raw.cursor?.defaultConfigOptions?.fast,
		raw.cursor?.default_config_options?.fast,
		raw._meta?.cursor?.fast,
		raw._meta?.cursor?.defaultFast,
		raw._meta?.cursor?.default_fast,
		raw._meta?.cursor?.defaultConfigOptions?.fast,
		raw._meta?.cursor?.default_config_options?.fast,
	];
}

function contextCandidatesFrom(raw: LooseSessionDefaults): unknown[] {
	return [
		raw.context,
		raw.defaultContext,
		raw.default_context,
		raw.defaultConfigOptions?.context,
		raw.default_config_options?.context,
		raw._meta?.context,
		raw._meta?.defaultContext,
		raw._meta?.default_context,
		raw._meta?.defaultConfigOptions?.context,
		raw._meta?.default_config_options?.context,
		raw.cursor?.context,
		raw.cursor?.defaultContext,
		raw.cursor?.default_context,
		raw.cursor?.defaultConfigOptions?.context,
		raw.cursor?.default_config_options?.context,
		raw._meta?.cursor?.context,
		raw._meta?.cursor?.defaultContext,
		raw._meta?.cursor?.default_context,
		raw._meta?.cursor?.defaultConfigOptions?.context,
		raw._meta?.cursor?.default_config_options?.context,
	];
}

/**
 * The ID of the assistant message after which JetBrains Air forks a session, from
 * `_meta.jetbrains.air.fork`. Older Air builds append `:segment:<n>` to the ID.
 */
function airForkMessageId(meta: ForkSessionRequest["_meta"]): string | undefined {
	const air = isObject(meta?.jetbrains) ? meta.jetbrains.air : undefined;
	const fork = isObject(air) ? air.fork : undefined;
	if (!isObject(fork) || fork.version !== 1 || typeof fork.messageId !== "string") {
		return undefined;
	}
	return fork.messageId.trim().replace(/:segment:\d+$/, "") || undefined;
}

/** Puts the ACP `messageId` of the current reply step on a text or thought chunk. */
function withReplyMessageId(
	notification: SessionNotification,
	reply: AssistantReply,
): SessionNotification {
	const update = notification.update;
	if (update.sessionUpdate === "agent_message_chunk" && update.content.type === "text") {
		return {
			...notification,
			update: { ...update, messageId: reply.text(update.content.text) },
		};
	}
	if (update.sessionUpdate === "agent_thought_chunk") {
		return { ...notification, update: { ...update, messageId: reply.thought() } };
	}
	return notification;
}

/** True while a turn runs, also between its Cursor runs. */
function isBusy(session: SessionState): boolean {
	return Boolean(session.activeTurn || session.activePrompt || session.activeRun);
}

/** The running turn, when a message sent now can still join it. */
function steerableTurn(session: SessionState): PromptTurn | undefined {
	const turn = session.activeTurn;
	return turn && !turn.closed && !session.cancelled ? turn : undefined;
}

/** `_meta.steering.idleBehavior` of a steering request. */
function steeringIdleBehavior(meta: unknown): string | undefined {
	const steering = isObject(meta) && isObject(meta.steering) ? meta.steering : undefined;
	return typeof steering?.idleBehavior === "string" ? steering.idleBehavior : undefined;
}

function promptResponse(
	stopReason: PromptResponse["stopReason"],
	usage: Usage | undefined,
): PromptResponse {
	return usage ? { stopReason, usage } : { stopReason };
}

interface ActivePromptState {
	assistantTextChunks: string[];
	turnArtifacts: TurnArtifact[];
}

interface ActiveRunState {
	cancel: () => void;
	steer?: CursorPromptRun["steer"];
}

/** A user message. `text` goes to Cursor; `historyText` is what the user typed. */
interface UserMessage {
	text: string;
	historyText: string;
	images?: RunPromptOptions["images"];
}

/** A message sent into a running turn. */
interface SteeredMessage {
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
interface PromptTurn {
	reply: AssistantReply;
	/** Messages sent into the turn, in the order they arrived. */
	steered: SteeredMessage[];
	/** Set when the turn runs no more messages; a message sent then waits for the next turn. */
	closed: boolean;
	/** Settles when the turn has ended. */
	done: Promise<PromptResponse>;
}

interface PromptAttemptResult {
	stopReason: PromptResponse["stopReason"];
	rejectedToolCalls: RejectedToolCall[];
	usage?: Usage;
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
	/** Estimated tokens in the context window after the last completed turn. */
	contextTokensUsed?: number;
	lastAgentModeId: AgentSessionModeId;
	/** Set by `session/cancel` for the current turn; a new turn clears it. */
	cancelled: boolean;
	activePrompt?: ActivePromptState;
	activeRun?: ActiveRunState;
	/** The current `session/prompt` turn, from its first moment, including all of its runs. */
	activeTurn?: PromptTurn;
	/** Keeps writes to the session history in order. */
	historyWrites?: Promise<void>;
	/** Incremented by `session/cancel`, so queued follow-up prompts know they were cancelled. */
	cancelGeneration: number;
	/** Aborted by `session/cancel` to stop waiting before an automatic retry. */
	retryWait?: AbortController;
	/** Present only when the client advertised `subagents`. */
	subagents?: SubagentTracker;
	backendSessionId?: string;
	/** Earlier visible history for a forked session whose Cursor agent was not copied. */
	historyPromptPrefix?: string;
	/** Every backend chat of the session; the session cost is the sum of their costs. */
	costChatIds: Set<string>;
	/** Last read cost of each backend chat; `undefined` when the backend reported none. */
	chatCosts: Map<string, ChatCost | undefined>;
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
	/** Populated from native `session/new` or `session/load` when available. */
	nativeSessionModels?: LegacySessionModels;
	/** Populated from the active runner's model catalog. */
	fallbackSessionModels?: LegacySessionModels;
	/** Set when `createBackend` attempted native `session/load`: `true` if load worked, `false` if we fell back to `session/new`. */
	nativeLoadSucceeded?: boolean;
	nativeAvailableCommands: AvailableCommand[];
	customSlashCommands: CustomSlashCommand[];
	customSkills: CustomSkill[];
	nativeClient?: NativeSessionBackend;
	nativeModelId?: string;
	pendingNativeSessionId?: string;
	nativeStartPromise?: Promise<void>;
	configMutationPromise?: Promise<void>;
	appliedNativeModeId?: NativeModeId;
	notificationsReady: boolean;
	pendingNotifications: SessionNotification[];
	modelCatalog?: CursorModelDescriptor[];
}

export interface CursorAcpAgentOptions {
	runner?: CursorRunner;
	auth?: CursorAuthClient;
	logger?: Logger;
	createNativeClient?: (
		options: CreateNativeSessionOptions,
		callbacks: NativeSessionCallbacks,
	) => NativeSessionBackend;
	nativeCommand?: string;
	/** Backoff before each automatic retry of a failed Cursor run; its length caps the retries. */
	promptRetryDelaysMs?: readonly number[];
	/** Delays after a turn at which the session cost is read. */
	costRefreshDelaysMs?: readonly number[];
}

export class CursorAcpAgent {
	private readonly sessions: Record<string, SessionState> = {};
	private clientCapabilities?: ClientCapabilities;
	private defaultModeId?: SessionModeId;
	private defaultModelId?: string;
	private defaultThinkingLevel?: string;
	private defaultFastValue?: string;
	private defaultContextValue?: string;

	private readonly runner: CursorRunner;
	private readonly auth: CursorAuthClient;
	private readonly logger: Logger;
	private readonly createNativeClient: (
		options: CreateNativeSessionOptions,
		callbacks: NativeSessionCallbacks,
	) => NativeSessionBackend;
	private readonly nativeCommand?: string;
	private readonly promptRetryDelaysMs: readonly number[];
	private readonly costRefreshDelaysMs: readonly number[];
	/** Time until which the last successful login check is valid. */
	private loggedInUntil = 0;

	constructor(
		private readonly client: CursorAcpClient,
		options: CursorAcpAgentOptions = {},
	) {
		this.logger = options.logger ?? console;
		this.runner = options.runner ?? new CursorSdkRunner(undefined, this.logger);
		this.auth = options.auth ?? new CursorAuth();
		this.nativeCommand = options.nativeCommand;
		this.promptRetryDelaysMs = options.promptRetryDelaysMs ?? DEFAULT_PROMPT_RETRY_DELAYS_MS;
		this.costRefreshDelaysMs = options.costRefreshDelaysMs ?? DEFAULT_COST_REFRESH_DELAYS_MS;
		this.createNativeClient =
			options.createNativeClient ??
			((nativeOptions, callbacks) => new CursorNativeAcpClient(nativeOptions, callbacks));
	}

	async initialize(request: InitializeRequest): Promise<InitializeResponse> {
		this.clientCapabilities = request.clientCapabilities;
		appendDebugLog("initialize.clientCapabilities", request.clientCapabilities ?? null);

		const initDefaults = this.extractInitializeDefaults(request);
		this.defaultModeId = initDefaults.modeId ?? getEnvDefaultMode();
		this.defaultModelId = initDefaults.modelId ?? getEnvDefaultModel();
		this.defaultThinkingLevel = initDefaults.thinkingLevel ?? getEnvDefaultThinking();
		this.defaultFastValue = initDefaults.fastValue;
		this.defaultContextValue = initDefaults.contextValue ?? getEnvDefaultContext();

		const authMethod: NonNullable<InitializeResponse["authMethods"]>[number] = {
			id: "cursor_login",
			name: "Cursor Login",
			description: "Authenticate the Cursor SDK in your browser",
		};
		const authMethods: NonNullable<InitializeResponse["authMethods"]> = [authMethod];
		if (request.clientCapabilities?.auth?.terminal === true) {
			authMethods.unshift({
				type: "terminal",
				id: "cursor_sdk_login",
				name: "Cursor SDK Login",
				description: "Open an interactive browser login for the Cursor SDK",
				args: ["login"],
			});
		}

		return {
			protocolVersion: 1,
			agentCapabilities: {
				loadSession: true,
				mcpCapabilities: {
					http: true,
					sse: true,
				},
				promptCapabilities: {
					image: true,
					embeddedContext: true,
				},
				sessionCapabilities: {
					_meta: {
						supportsSessionModes: true,
						supportsSetMode: true,
					},
					fork: {},
					resume: {},
					close: {},
					list: {},
					delete: {},
					status: {},
					options: {},
					title: {},
					additionalDirectories: {},
				},
				auth: {
					status: {},
					logout: {},
				},
			},
			agentInfo: {
				name: packageJson.name,
				title: "Cursor SDK",
				version: adapterVersion(),
			},
			authMethods,
			// JetBrains Air and AI Assistant read this top-level flag and then send messages
			// that the user sends during a turn as `_session/steering` requests.
			...(isSteeringEnabled() ? { _meta: { steering: { supported: true } } } : {}),
		};
	}

	async newSession(params: NewSessionRequest): Promise<ExtendedNewSessionResponse> {
		this.validateInitialConfigOptions(params.configOptions);
		const sessionId = randomUUID();
		return await this.createSession({
			sessionId,
			cwd: params.cwd,
			additionalDirectories: params.additionalDirectories,
			mcpServers: params.mcpServers,
			initialConfigOptions: params.configOptions,
			preferredModeId: this.extractRequestedInitialMode(params),
			preferredModelId: this.extractRequestedInitialModel(params),
			preferredThinkingLevel: this.extractRequestedInitialThinking(params),
			preferredFastValue: this.extractRequestedInitialFast(params),
			preferredContextValue: this.extractRequestedInitialContext(params),
		});
	}

	/**
	 * Copies the source session's Cursor agent and visible history to a new session. When the
	 * agent cannot be copied, the next prompt carries the visible history instead. A JetBrains
	 * Air fork point ends the copied history at that assistant message.
	 */
	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		const source = this.sessions[params.sessionId];
		const sourceFilePath = await findSessionFile(params.sessionId, source?.cwd ?? params.cwd);
		if (!source && !sourceFilePath) {
			throw RequestError.invalidParams(undefined, `Session not found: ${params.sessionId}`);
		}
		const meta = sourceFilePath ? await readSessionMeta(sourceFilePath) : {};
		const sourceCwd = source?.cwd ?? meta.cwd ?? params.cwd;
		const sourceBackendSessionId = source ? source.backendSessionId : meta.backendSessionId;
		const forkMessageId = airForkMessageId(params._meta);
		const forkPoint =
			forkMessageId && sourceFilePath
				? await findHistoryForkPoint(sourceFilePath, params.sessionId, forkMessageId)
				: undefined;
		if (forkMessageId && !forkPoint) {
			throw RequestError.invalidParams(
				{ messageId: forkMessageId },
				`Fork point message ${forkMessageId} was not found in session ${params.sessionId}`,
			);
		}

		const sessionId = randomUUID();
		// The copied Cursor agent holds every turn, so a fork before the last turn cannot use it.
		const backendSessionId =
			forkPoint && !forkPoint.latest
				? undefined
				: await this.forkBackendSession({
						sourceSessionId: params.sessionId,
						sourceCwd,
						sourceBackendSessionId,
						cwd: params.cwd,
					});
		let filePath: string | undefined;
		if (sourceFilePath) {
			await copySessionHistory({
				sourceFilePath,
				sourceSessionId: params.sessionId,
				cwd: params.cwd,
				sessionId,
				messageCount: forkPoint?.messageCount,
			});
			filePath = sessionFilePath(params.cwd, sessionId);
		}
		const historyPromptPrefix =
			!backendSessionId && filePath
				? await buildHistoryPromptPrefix(filePath, sessionId)
				: undefined;

		const response = await this.createSession({
			sessionId,
			cwd: params.cwd,
			additionalDirectories: params.additionalDirectories,
			mcpServers: params.mcpServers ?? source?.mcpServers,
			preferredModeId: source?.modeId ?? meta.modeId,
			preferredModelId: source ? (source.configuredModelId ?? source.modelId) : meta.modelId,
			preferredThinkingLevel: source
				? (source.configuredThinkingLevel ?? source.thinkingLevel)
				: meta.thinkingLevel,
			preferredFastValue: source
				? (source.configuredFastValue ?? source.fastValue)
				: meta.fastValue,
			preferredContextValue: source
				? (source.configuredContextValue ?? source.contextValue)
				: meta.contextValue,
			preferredBackendSessionId: backendSessionId,
			historyPromptPrefix,
		});
		const session = this.requireSession(sessionId);
		await this.persistSessionMeta(session);

		// Like `session/resume`, a fork does not replay the history: the client has it.
		return await this.withDeferredSessionNotifications(session, async () => {
			if (historyPromptPrefix) {
				await this.emitNotice(
					session,
					"warning",
					"Cursor context not copied",
					"The adapter sends the visible history with the next prompt. Tool results and file contents from the earlier turns can be missing.",
				);
			}
			return { ...this.buildResumeResponse(session, response), sessionId };
		});
	}

	/** Returns the ID of the copied Cursor agent, or `undefined` when it was not copied. */
	private async forkBackendSession(options: {
		sourceSessionId: string;
		sourceCwd: string;
		sourceBackendSessionId: string | undefined;
		cwd: string;
	}): Promise<string | undefined> {
		if (!options.sourceBackendSessionId || !this.runner.forkChat) {
			return undefined;
		}
		try {
			return await this.runner.forkChat({
				backendSessionId: options.sourceBackendSessionId,
				sourceWorkspace: options.sourceCwd,
				workspace: options.cwd,
			});
		} catch (error) {
			this.logger.error(
				`[cursor-acp] Unable to copy the Cursor agent of session ${options.sourceSessionId}`,
				error,
			);
			return undefined;
		}
	}

	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		this.validateInitialConfigOptions(params.configOptions);
		const filePath = await findSessionFile(params.sessionId, params.cwd);
		const meta = filePath ? await readSessionMeta(filePath) : {};
		const response = await this.createSession({
			sessionId: params.sessionId,
			cwd: params.cwd,
			additionalDirectories: params.additionalDirectories,
			mcpServers: params.mcpServers,
			initialConfigOptions: params.configOptions,
			preferredModeId: meta.modeId,
			preferredModelId: meta.modelId,
			preferredThinkingLevel: meta.thinkingLevel,
			preferredFastValue: meta.fastValue,
			preferredContextValue: meta.contextValue,
			preferredBackendSessionId: meta.backendSessionId,
			costChatIds: meta.backendSessionIds,
			title: meta.title,
		});

		// Unlike `session/load`, `session/resume` does not replay the history.
		const session = this.requireSession(params.sessionId);
		this.scheduleCostRefresh(session, [0]);
		return this.buildResumeResponse(session, response);
	}

	/** Compatibility alias for callers that still use the pre-1.9 `unstable_` name. */
	async unstable_resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		return await this.resumeSession(params);
	}

	async unstable_listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		const PAGE_SIZE = 50;
		const sessions = await listSessions(params.cwd ?? undefined);

		let startIndex = 0;
		if (params.cursor) {
			try {
				const decoded = Buffer.from(params.cursor, "base64").toString("utf-8");
				const cursorData = JSON.parse(decoded) as { offset?: unknown };
				if (typeof cursorData.offset === "number" && cursorData.offset >= 0) {
					startIndex = cursorData.offset;
				}
			} catch {
				// Invalid cursor, start from the beginning.
			}
		}

		const pageOfSessions = sessions.slice(startIndex, startIndex + PAGE_SIZE);
		const hasMore = startIndex + PAGE_SIZE < sessions.length;

		if (!hasMore) {
			return { sessions: pageOfSessions };
		}

		const nextCursor = Buffer.from(JSON.stringify({ offset: startIndex + PAGE_SIZE })).toString(
			"base64",
		);

		return {
			sessions: pageOfSessions,
			nextCursor,
		};
	}

	/** Compatibility alias for clients that call stable `session/list`. */
	async listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		return await this.unstable_listSessions(params);
	}

	async loadSession(params: {
		sessionId: string;
		cwd: string;
		additionalDirectories?: string[];
		mcpServers?: NewSessionRequest["mcpServers"];
		configOptions?: InitialSessionConfigOption[];
	}): Promise<{
		modes: NewSessionResponse["modes"];
		models?: LegacySessionModels;
		configOptions?: NewSessionResponse["configOptions"];
	}> {
		this.validateInitialConfigOptions(params.configOptions);
		const filePath = await findSessionFile(params.sessionId, params.cwd);
		if (!filePath) {
			this.logger.error(
				`[cursor-acp] Session file not found for sessionId: ${params.sessionId}, creating new session`,
			);

			const response = await this.createSession({
				sessionId: params.sessionId,
				cwd: params.cwd,
				additionalDirectories: params.additionalDirectories,
				mcpServers: params.mcpServers,
				initialConfigOptions: params.configOptions,
			});
			await this.emitNotice(
				this.requireSession(params.sessionId),
				"warning",
				"Saved session not found",
				"The adapter started a new, empty session with the same ID.",
			);

			return {
				modes: response.modes,
				models: response.models,
				configOptions: response.configOptions,
			};
		}

		const meta = await readSessionMeta(filePath);
		const response = await this.createSession({
			sessionId: params.sessionId,
			cwd: params.cwd,
			additionalDirectories: params.additionalDirectories,
			mcpServers: params.mcpServers,
			initialConfigOptions: params.configOptions,
			preferredModeId: meta.modeId,
			preferredModelId: meta.modelId,
			preferredThinkingLevel: meta.thinkingLevel,
			preferredFastValue: meta.fastValue,
			preferredContextValue: meta.contextValue,
			preferredBackendSessionId: meta.backendSessionId,
			costChatIds: meta.backendSessionIds,
			title: meta.title,
		});

		const session = this.requireSession(params.sessionId);
		this.scheduleCostRefresh(session, [0]);

		// The history goes out before the response, as `session/load` requires. Commands and
		// notices follow the response, so they do not interleave with the history.
		return await this.withDeferredSessionNotifications(session, async () => {
			await this.replayStoredSessionHistory(session, filePath);
			return {
				modes: availableModes(session.modeId),
				models: session.nativeSessionModels ?? response.models,
				configOptions: this.buildConfigOptions(
					session,
					session.nativeSessionModels ?? response.models,
				),
			};
		});
	}

	async authenticate(params: AuthenticateRequest): Promise<void> {
		if (params.methodId !== "cursor_login" && params.methodId !== "cursor-login") {
			throw RequestError.invalidParams(
				{ methodId: params.methodId },
				`Unsupported auth method: ${params.methodId}`,
			);
		}

		this.loggedInUntil = 0;
		const status = await this.auth.ensureLoggedIn();
		if (!status.loggedIn) {
			throw RequestError.authRequired();
		}
	}

	async authStatus(_params?: AuthStatusRequest): Promise<AuthStatusResponse> {
		try {
			const status = await this.auth.status();
			if (!status.loggedIn) {
				return { state: "unauthenticated" };
			}
			return {
				state: "authenticated",
				accounts: [
					{
						label: status.account,
						...(status.raw ? { description: status.raw } : {}),
						active: true,
						...(status.account.includes("@") ? { email: status.account } : {}),
					},
				],
			};
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to read auth status", error);
			return { state: "unknown" };
		}
	}

	async logout(_params?: LogoutRequest): Promise<LogoutResponse> {
		await this.auth.logout();
		this.loggedInUntil = 0;
		return {};
	}

	async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
		const active = this.sessions[params.sessionId];
		const filePath = await findSessionFile(params.sessionId, active?.cwd ?? process.cwd());
		if (!active && !filePath) {
			throw RequestError.sessionNotFound(params.sessionId);
		}
		const meta = filePath ? await readSessionMeta(filePath) : {};
		const backendSessionId = active?.backendSessionId ?? meta.backendSessionId;
		const sessionCwd = active?.cwd ?? meta.cwd ?? process.cwd();

		if (active) {
			await this.closeSession({ sessionId: params.sessionId });
		}
		if (filePath) {
			await deleteSessionFile(filePath);
		}
		if (backendSessionId && this.runner.deleteChat) {
			try {
				await this.runner.deleteChat(backendSessionId, sessionCwd);
			} catch (error) {
				this.logger.warn?.("[cursor-acp] Unable to delete Cursor agent", error);
			}
		}
		return {};
	}

	async setSessionTitle(params: SetSessionTitleRequest): Promise<SetSessionTitleResponse> {
		const title = sanitizeSessionTitle(params.title);
		if (!title) {
			throw RequestError.invalidParams(
				{ title: params.title },
				"Session title cannot be empty",
			);
		}
		const active = this.sessions[params.sessionId];
		const filePath = await findSessionFile(params.sessionId, active?.cwd ?? process.cwd());
		if (!active && !filePath) {
			throw RequestError.sessionNotFound(params.sessionId);
		}

		if (active) {
			active.title = title;
			await this.persistSessionMeta(active);
			await this.emitOrQueueNotification(active, {
				sessionId: active.sessionId,
				update: {
					sessionUpdate: "session_info_update",
					title,
				},
			});
		} else if (filePath) {
			const meta = await readSessionMeta(filePath);
			await recordSessionTitle(filePath, meta.cwd ?? process.cwd(), params.sessionId, title);
		}
		return { title };
	}

	async sessionStatus(params: SessionStatusRequest): Promise<SessionStatusResponse> {
		if (this.sessions[params.sessionId]) {
			return { status: "open" };
		}
		const filePath = await findSessionFile(params.sessionId, process.cwd());
		if (filePath) {
			return { status: "saved" };
		}
		throw RequestError.sessionNotFound(params.sessionId);
	}

	async sessionOptions(params: SessionOptionsRequest): Promise<SessionOptionsResponse> {
		let modeId: SessionModeId = this.defaultModeId ?? DEFAULT_MODE_ID;
		let configuredModelId = this.defaultModelId;
		let configuredThinkingLevel = this.defaultThinkingLevel;
		let configuredFastValue = this.defaultFastValue;
		let configuredContextValue = this.defaultContextValue;
		let existingCatalog: CursorModelDescriptor[] | undefined;

		if (params.sessionId) {
			const active = this.sessions[params.sessionId];
			if (active) {
				modeId = active.modeId;
				configuredModelId = active.configuredModelId ?? active.modelId;
				configuredThinkingLevel = active.configuredThinkingLevel ?? active.thinkingLevel;
				configuredFastValue = active.configuredFastValue ?? active.fastValue;
				configuredContextValue = active.configuredContextValue ?? active.contextValue;
				existingCatalog = active.modelCatalog;
			} else {
				const filePath = await findSessionFile(params.sessionId, params.cwd);
				if (!filePath) {
					throw RequestError.sessionNotFound(params.sessionId);
				}
				const meta = await readSessionMeta(filePath);
				modeId = meta.modeId ?? modeId;
				configuredModelId = meta.modelId ?? configuredModelId;
				configuredThinkingLevel = meta.thinkingLevel ?? configuredThinkingLevel;
				configuredFastValue = meta.fastValue ?? configuredFastValue;
				configuredContextValue = meta.contextValue ?? configuredContextValue;
			}
		}

		let listed: CursorModelDescriptor[] = [];
		try {
			listed = await this.runner.listModels();
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to list models for session/options", error);
		}

		const modelCatalog = withCliModelParameters(mergeModelCatalogs(listed, existingCatalog));
		const snapshot: SessionState = {
			sessionId: params.sessionId ?? "options-snapshot",
			cwd: params.cwd,
			workspaceRoots: [params.cwd, ...(params.additionalDirectories ?? [])],
			modeId,
			modelId: resolveModelId(configuredModelId, modelCatalog) ?? configuredModelId,
			configuredModelId: resolveModelId(configuredModelId, modelCatalog) ?? configuredModelId,
			configuredThinkingLevel,
			configuredFastValue,
			configuredContextValue,
			lastAgentModeId: isAgentSessionMode(modeId) ? modeId : "auto-review",
			cancelled: false,
			cancelGeneration: 0,
			nativeAvailableCommands: [],
			customSlashCommands: [],
			customSkills: [],
			notificationsReady: false,
			pendingNotifications: [],
			costChatIds: new Set(),
			chatCosts: new Map(),
			modelCatalog,
		};

		const hasSelectedModel =
			typeof snapshot.modelId === "string" &&
			modelCatalog.some((model) => model.modelId === snapshot.modelId);
		if (!hasSelectedModel && !snapshot.configuredModelId) {
			snapshot.modelId =
				modelCatalog.find((model) => model.current)?.modelId ?? modelCatalog[0]?.modelId;
		}
		this.syncModelParameters(snapshot);

		const models: LegacySessionModels = {
			availableModels: modelCatalog.map((model) => ({
				modelId: model.modelId,
				name: model.name,
				description: this.modelHoverDescription(model.modelId, model.name),
			})),
			currentModelId: snapshot.modelId ?? "auto",
		};
		return {
			modes: availableModes(snapshot.modeId),
			configOptions: this.buildConfigOptions(snapshot, models),
		};
	}

	/** A successful check is kept for some minutes; a sign-in failure clears it. */
	private async requireLogin(): Promise<void> {
		if (Date.now() < this.loggedInUntil) {
			return;
		}
		const status = await this.auth.status();
		if (!status.loggedIn) {
			throw RequestError.authRequired();
		}
		this.loggedInUntil = Date.now() + LOGIN_CHECK_TTL_MS;
	}

	async prompt(params: PromptRequest): Promise<PromptResponse> {
		const session = this.requireSession(params.sessionId);
		const text = promptToCursorText(params);
		const message: UserMessage = {
			text,
			historyText: text,
			images: promptToCursorImages(params),
		};
		if (session.activeTurn) {
			return await this.promptDuringTurn(session, message);
		}
		return await this.runTurn(session, message);
	}

	/**
	 * A prompt sent during a turn joins that turn. An adapter command waits until the turn
	 * has ended, because it needs an idle session.
	 */
	private async promptDuringTurn(
		session: SessionState,
		message: UserMessage,
	): Promise<PromptResponse> {
		if (!isSteeringEnabled()) {
			throw RequestError.invalidParams(
				undefined,
				"Cannot send a prompt while another prompt is in progress",
			);
		}

		const turn = steerableTurn(session);
		const steered = turn && this.steerableMessage(session, message);
		if (turn && steered) {
			await this.steerTurn(session, turn, steered);
			await this.emitNotice(session, "info", "Message added to the running turn");
			const result = await turn.done;
			return { stopReason: result.stopReason };
		}

		const generation = session.cancelGeneration;
		await this.emitNotice(
			session,
			"info",
			"Message queued",
			"The message runs after the current turn ends.",
		);
		while (session.activeTurn) {
			await session.activeTurn.done.catch(() => undefined);
		}
		if (
			session.cancelGeneration !== generation ||
			this.sessions[session.sessionId] !== session
		) {
			return { stopReason: "cancelled" };
		}
		return await this.runTurn(session, message);
	}

	/**
	 * Handles `_session/steering`, the steering extension of JetBrains Air and AI Assistant: a
	 * message sent into the running turn. Without a running turn, the answer is
	 * `promptRequired` if the client asks for it, else "method not found". For both answers,
	 * the client sends the message as the next turn. Air also stops sending steering requests
	 * on that connection after "method not found".
	 */
	private async handleSteeringRequest(
		method: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		if (
			typeof params.sessionId !== "string" ||
			params.sessionId.length === 0 ||
			!Array.isArray(params.prompt) ||
			params.prompt.length === 0
		) {
			throw RequestError.invalidParams(
				undefined,
				"Steering needs a sessionId and a non-empty prompt",
			);
		}
		if (!isSteeringEnabled()) {
			throw RequestError.methodNotFound(method);
		}
		const request = { sessionId: params.sessionId, prompt: params.prompt } as PromptRequest;
		const session = this.requireSession(request.sessionId);
		const text = promptToCursorText(request);
		const message: UserMessage = {
			text,
			historyText: text,
			images: promptToCursorImages(request),
		};
		const turn = steerableTurn(session);
		const steered = turn && this.steerableMessage(session, message);
		if (turn && steered) {
			await this.steerTurn(session, turn, steered);
			return { outcome: "injected" };
		}
		if (!turn && steeringIdleBehavior(params._meta) === "promptRequired") {
			return { outcome: "promptRequired", reason: "noRunningTurn" };
		}
		throw RequestError.methodNotFound(method);
	}

	/**
	 * The message to send into a running turn, with a custom command or skill expanded.
	 * `undefined` for an adapter command such as `/model`, which needs an idle session.
	 */
	private steerableMessage(session: SessionState, message: UserMessage): UserMessage | undefined {
		const slash = parseLeadingSlashCommand(message.text);
		if (!slash.hasSlash || this.hasNativeSlashCommand(session, slash.command)) {
			return message;
		}
		if (isBuiltInSlashCommand(slash.command)) {
			return undefined;
		}
		return this.withExpandedSlashCommand(session, message);
	}

	private withExpandedSlashCommand(session: SessionState, message: UserMessage): UserMessage {
		const slash = parseLeadingSlashCommand(message.text);
		if (!slash.hasSlash) {
			return message;
		}
		const expanded =
			resolveCustomSlashCommandPrompt(
				slash.command,
				slash.args,
				session.customSlashCommands,
			) ?? resolveSkillSlashCommandPrompt(slash.command, slash.args, session.customSkills);
		return expanded ? { ...message, text: expanded } : message;
	}

	/**
	 * Sends a message into the running turn. The SDK delivers it into the running Cursor run
	 * at the next model step; when it cannot, the message gets a run of its own before the
	 * turn ends. The reply so far and the message go to the history in the order shown.
	 */
	private async steerTurn(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
	): Promise<void> {
		const replyPart = turn.reply.take();
		const steer = message.images?.length ? undefined : session.activeRun?.steer;
		const entry: SteeredMessage = { message, state: steer ? "pending" : "run" };
		turn.steered.push(entry);
		if (steer) {
			entry.settled = steer(message.text).then(
				(outcome) => {
					if (entry.state === "pending") {
						entry.state = outcome === "complete_delivered" ? "delivered" : "run";
					}
				},
				(error: unknown) => {
					this.logger.warn?.(
						"[cursor-acp] Steering failed; the message gets a run of its own",
						error,
					);
					if (entry.state === "pending") {
						entry.state = "run";
					}
				},
			);
		}

		await this.recordHistory(session, async () => {
			if (replyPart?.text) {
				await recordAssistantMessage(
					session.cwd,
					session.sessionId,
					replyPart.text,
					replyPart.messageIds,
				);
			}
			await recordUserMessage(session.cwd, session.sessionId, message.historyText);
		});
	}

	/**
	 * Waits for the steer calls of a run that has ended. The SDK settles them when its run
	 * ends; one that has no outcome after the wait gets a run of its own.
	 */
	private async settlePendingSteers(turn: PromptTurn): Promise<void> {
		const pending = turn.steered.filter((entry) => entry.state === "pending");
		if (pending.length === 0) {
			return;
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		await Promise.race([
			Promise.all(pending.map((entry) => entry.settled)),
			new Promise<void>((resolve) => {
				timer = setTimeout(resolve, STEER_SETTLE_TIMEOUT_MS);
			}),
		]);
		clearTimeout(timer);
		for (const entry of pending) {
			if (entry.state === "pending") {
				entry.state = "run";
			}
		}
	}

	/** Takes the steered messages that need a run of their own, joined into one message. */
	private takeFollowUp(turn: PromptTurn): UserMessage | undefined {
		const entries = turn.steered.filter((entry) => entry.state === "run");
		if (entries.length === 0) {
			return undefined;
		}
		for (const entry of entries) {
			entry.state = "taken";
		}
		const images = entries.flatMap((entry) => entry.message.images ?? []);
		return {
			text: entries.map((entry) => entry.message.text).join("\n\n"),
			historyText: entries.map((entry) => entry.message.historyText).join("\n\n"),
			...(images.length > 0 ? { images } : {}),
		};
	}

	/** Runs a turn. The session counts as busy from the first moment, before any wait. */
	private async runTurn(session: SessionState, message: UserMessage): Promise<PromptResponse> {
		let settle!: (result: Promise<PromptResponse>) => void;
		const done = new Promise<PromptResponse>((resolve) => {
			settle = resolve;
		});
		void done.catch(() => undefined);
		const turn: PromptTurn = { reply: new AssistantReply(), steered: [], closed: false, done };
		session.activeTurn = turn;
		session.cancelled = false;
		const result = this.executeTurn(session, turn, message);
		settle(result);
		try {
			return await result;
		} finally {
			if (session.activeTurn === turn) {
				session.activeTurn = undefined;
			}
			this.scheduleCostRefresh(session, this.costRefreshDelaysMs);
		}
	}

	private async executeTurn(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
	): Promise<PromptResponse> {
		try {
			const cursorMessage = await this.runSlashCommand(session, message);
			let stopReason: PromptResponse["stopReason"] = "end_turn";
			let usage: Usage | undefined;
			if (cursorMessage) {
				await this.requireLogin();
				await this.recordUserText(session, message);
				({ stopReason, usage } = await this.runWithApproval(session, turn, cursorMessage));
			}
			for (
				let followUp = this.takeFollowUp(turn);
				followUp && !session.cancelled && stopReason !== "cancelled";
				followUp = this.takeFollowUp(turn)
			) {
				const result = await this.runWithApproval(session, turn, followUp);
				stopReason = result.stopReason;
				usage = addAcpUsage(usage, result.usage);
			}
			return promptResponse(session.cancelled ? "cancelled" : stopReason, usage);
		} finally {
			// Before the first wait: after the last follow-up check, nothing can join the turn.
			turn.closed = true;
			await this.recordReplyPart(session, turn);
		}
	}

	private async recordUserText(session: SessionState, message: UserMessage): Promise<void> {
		await this.recordHistory(session, async () => {
			await recordUserMessage(session.cwd, session.sessionId, message.historyText);
		});
	}

	/**
	 * Runs an adapter command such as `/model` and answers it. Returns the message to send
	 * to Cursor instead, with a custom command or skill expanded, or `undefined` when the
	 * adapter answered.
	 */
	private async runSlashCommand(
		session: SessionState,
		message: UserMessage,
	): Promise<UserMessage | undefined> {
		const slash = parseLeadingSlashCommand(message.text);
		if (!slash.hasSlash || this.hasNativeSlashCommand(session, slash.command)) {
			return message;
		}

		const handled = await handleSlashCommand(slash.command, slash.args, {
			session,
			auth: this.auth,
			listModels: async () => await this.runner.listModels(),
			availableCommands: this.availableCommandsForSession(session),
			onModeChanged: async (modeId) => {
				await this.applySessionMode(session, modeId);
				await this.emitOrQueueNotification(session, {
					sessionId: session.sessionId,
					update: {
						sessionUpdate: "current_mode_update",
						currentModeId: session.modeId,
					},
				});
				await this.emitOrQueueNotification(session, {
					sessionId: session.sessionId,
					update: {
						sessionUpdate: "config_option_update",
						configOptions: this.buildConfigOptions(session),
					},
				});
			},
			onModelChanged: async (modelId) => {
				session.modelId = modelId;
				session.configuredModelId = modelId;
				this.syncModelParameters(session);
				await this.applyNativeModelIfConnected(session);
				await this.persistSessionMeta(session);
				await this.emitOrQueueNotification(session, {
					sessionId: session.sessionId,
					update: {
						sessionUpdate: "config_option_update",
						configOptions: this.buildConfigOptions(session),
					},
				});
				await this.emitUsageUpdate(session);
			},
			onLoginChanged: () => {
				this.loggedInUntil = 0;
			},
			onSummarize: this.runner.summarizeChat
				? async () => await this.summarizeSession(session)
				: undefined,
		});
		if (!handled.handled) {
			return this.withExpandedSlashCommand(session, message);
		}

		await this.recordUserText(session, message);
		if (handled.responseText && !session.cancelled) {
			const messageId = randomUUID();
			await this.client.sessionUpdate({
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text: handled.responseText,
					},
					messageId,
				},
			});
			await this.recordHistory(session, async () => {
				await recordAssistantMessage(
					session.cwd,
					session.sessionId,
					handled.responseText!,
					messageId,
				);
			});
		}
		return undefined;
	}

	/**
	 * Runs one message. When Auto-review stopped a tool call, the client is asked for
	 * approval, and an approved message runs again without Auto-review.
	 */
	private async runWithApproval(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
	): Promise<{ stopReason: PromptResponse["stopReason"]; usage?: Usage }> {
		await this.requireLogin();
		const first = await this.runPromptAttemptWithRetries(session, turn, message, false);
		if (first.stopReason === "cancelled" || session.cancelled) {
			return { stopReason: "cancelled", usage: first.usage };
		}

		const rejected = first.rejectedToolCalls[0];
		if (
			first.stopReason !== "end_turn" ||
			!rejected ||
			(session.modeId !== "default" && session.modeId !== "auto-review")
		) {
			return first;
		}

		await this.emitNotice(
			session,
			"warning",
			"Auto-review stopped a tool call",
			rejected.title,
		);
		const approved = await this.requestPermissionToRetry(session.sessionId, rejected);
		if (session.cancelled) {
			return { stopReason: "cancelled", usage: first.usage };
		}
		if (approved === "reject") {
			return first;
		}
		if (approved === "allow_always") {
			this.setSessionModeState(session, "yolo");
			await this.persistSessionMeta(session);
			await this.client.sessionUpdate({
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "current_mode_update",
					currentModeId: session.modeId,
				},
			});
		}

		const retry = await this.runPromptAttemptWithRetries(session, turn, message, true);
		return { stopReason: retry.stopReason, usage: addAcpUsage(first.usage, retry.usage) };
	}

	/** Writes to the session history in call order. */
	private async recordHistory(session: SessionState, write: () => Promise<void>): Promise<void> {
		const result = (session.historyWrites ?? Promise.resolve()).then(write);
		session.historyWrites = result.catch(() => undefined);
		await result;
	}

	/** Saves the reply text that is not in the history yet, also when the turn failed. */
	private async recordReplyPart(session: SessionState, turn: PromptTurn): Promise<void> {
		const part = turn.reply.take();
		if (!part?.text) {
			return;
		}
		try {
			await this.recordHistory(session, async () => {
				await recordAssistantMessage(
					session.cwd,
					session.sessionId,
					part.text,
					part.messageIds,
				);
			});
		} catch (error) {
			this.logger.error(
				"[cursor-acp] Unable to save the reply to the session history",
				error,
			);
		}
	}

	async cancel(params: CancelNotification): Promise<void> {
		const session = this.sessions[params.sessionId];
		if (session) {
			await this.cancelSession(session);
		}
	}

	private async cancelSession(session: SessionState): Promise<void> {
		session.cancelled = true;
		session.cancelGeneration += 1;
		session.retryWait?.abort();
		session.activeRun?.cancel();
		await session.nativeClient?.cancel();
	}

	/** Cancels the turn of a session and waits a short time for it to end. */
	private async stopSession(session: SessionState): Promise<void> {
		const turn = session.activeTurn;
		if (!turn) {
			return;
		}
		await this.cancelSession(session);
		await Promise.race([
			turn.done.catch(() => undefined),
			sleep(SHUTDOWN_TIMEOUT_MS, undefined, { ref: false }),
		]);
	}

	/** Stops the session and frees its Cursor agent. A later resume or load restores it. */
	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		const session = this.sessions[params.sessionId];
		if (!session) {
			return {};
		}
		delete this.sessions[params.sessionId];
		session.costRefreshAbort?.abort();
		session.costRefreshAbort = undefined;
		await this.stopSession(session);
		await session.nativeClient?.close();
		if (session.backendSessionId) {
			try {
				await this.runner.closeChat?.(session.backendSessionId);
			} catch (error) {
				this.logger.warn?.("[cursor-acp] Unable to close the Cursor agent", error);
			}
		}
		return {};
	}

	/** Cancels every running turn, so that saved agents do not keep a run that never ends. */
	async dispose(): Promise<void> {
		const sessions = Object.values(this.sessions);
		for (const session of sessions) {
			session.costRefreshAbort?.abort();
			session.costRefreshAbort = undefined;
		}
		await Promise.all(sessions.map(async (session) => await this.stopSession(session)));
		await Promise.all(sessions.map(async (session) => await session.nativeClient?.close()));
		await this.runner.dispose?.();
	}

	async unstable_setSessionModel(
		params: LegacySetSessionModelRequest,
	): Promise<LegacySetSessionModelResponse | void> {
		const session = this.requireSession(params.sessionId);
		return await this.withSessionConfigMutation(session, async () => {
			if (isBusy(session)) {
				throw RequestError.invalidParams(
					undefined,
					"Cannot change model during an active prompt",
				);
			}

			session.modelId = normalizeModelId(params.modelId);
			session.configuredModelId = session.modelId;
			this.syncModelParameters(session);
			await this.applyNativeModelIfConnected(session);
			await this.persistSessionMeta(session);
			return {};
		});
	}

	async setSessionConfigOption(
		params: SetSessionConfigOptionRequest,
	): Promise<SetSessionConfigOptionResponse> {
		const session = this.requireSession(params.sessionId);
		const value =
			(params.configId === FAST_PARAM_ID || params.configId === THINKING_PARAM_ID) &&
			typeof params.value === "boolean"
				? String(params.value)
				: params.value;
		if (typeof value !== "string") {
			throw RequestError.invalidParams(
				undefined,
				`Invalid value for config option ${params.configId}: ${String(params.value)}`,
			);
		}

		const response = await this.withSessionConfigMutation(session, async () => {
			return await this.setSessionConfigOptionLocked(session, params.configId, value);
		});
		await this.emitOrQueueNotification(session, {
			sessionId: session.sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: response.configOptions,
			},
		});
		await this.emitUsageUpdate(session);
		return response;
	}

	/**
	 * Sends `usage_update` when the context usage or the session cost is known. A `size` of 0
	 * means that the window size is unknown; it is sent only to carry the cost.
	 */
	private async emitUsageUpdate(session: SessionState): Promise<void> {
		const windowSize = contextWindowTokens(session.contextValue);
		const contextKnown = windowSize !== undefined && session.contextTokensUsed !== undefined;
		if (!contextKnown && !session.cost) {
			return;
		}
		const size = contextKnown ? windowSize : 0;
		const used = session.contextTokensUsed ?? 0;
		await this.emitOrQueueNotification(session, {
			sessionId: session.sessionId,
			update: {
				sessionUpdate: "usage_update",
				used: contextKnown ? Math.min(used, size) : used,
				size,
				...(session.cost
					? {
							cost: {
								amount: session.cost.chargedCents / 100,
								currency: "USD",
								_meta: { rawCostUsd: session.cost.rawCostCents / 100 },
							},
						}
					: {}),
			},
		});
	}

	/** Reads the session cost after each delay and sends `usage_update` when it changes. */
	private scheduleCostRefresh(session: SessionState, delaysMs: readonly number[]): void {
		if (!this.runner.getChatCost || session.costChatIds.size === 0) {
			return;
		}
		session.costRefreshAbort?.abort();
		const abort = new AbortController();
		session.costRefreshAbort = abort;
		const previous = session.costRefresh ?? Promise.resolve();
		const refresh = previous.then(async () => {
			for (const delayMs of delaysMs) {
				if (abort.signal.aborted || this.sessions[session.sessionId] !== session) {
					return;
				}
				if (delayMs > 0) {
					try {
						await sleep(delayMs, undefined, { ref: false, signal: abort.signal });
					} catch {
						return;
					}
				}
				if (abort.signal.aborted || this.sessions[session.sessionId] !== session) {
					return;
				}
				try {
					await this.refreshSessionCost(session);
				} catch (error: unknown) {
					this.logger.warn?.("[cursor-acp] Unable to read the session cost", error);
				}
			}
		});
		session.costRefresh = refresh.catch((error: unknown) => {
			this.logger.warn?.("[cursor-acp] Unable to read the session cost", error);
		});
	}

	private async refreshSessionCost(session: SessionState): Promise<void> {
		for (const chatId of session.costChatIds) {
			// Only the current chat gets new usage; retry earlier chats if cost had not landed yet.
			if (
				chatId === session.backendSessionId ||
				session.chatCosts.get(chatId) === undefined
			) {
				session.chatCosts.set(chatId, await this.runner.getChatCost!(chatId));
			}
		}

		let total: ChatCost | undefined;
		for (const cost of session.chatCosts.values()) {
			if (cost) {
				total = {
					chargedCents: (total?.chargedCents ?? 0) + cost.chargedCents,
					rawCostCents: (total?.rawCostCents ?? 0) + cost.rawCostCents,
				};
			}
		}
		if (
			!total ||
			(total.chargedCents === session.cost?.chargedCents &&
				total.rawCostCents === session.cost?.rawCostCents)
		) {
			return;
		}
		session.cost = total;
		await this.emitUsageUpdate(session);
	}

	private async setSessionConfigOptionLocked(
		session: SessionState,
		configId: string,
		value: string,
	): Promise<SetSessionConfigOptionResponse> {
		if (configId === "mode") {
			const modeId = normalizeModeId(value);
			if (!modeId) {
				throw RequestError.invalidParams(undefined, `Invalid mode: ${value}`);
			}
			await this.applySessionMode(session, modeId);
			return { configOptions: this.buildConfigOptions(session) };
		}

		if (configId === "model") {
			if (isBusy(session)) {
				throw RequestError.invalidParams(
					undefined,
					"Cannot change model during an active prompt",
				);
			}
			session.modelId = normalizeModelId(value);
			session.configuredModelId = session.modelId;
			this.syncModelParameters(session);
			await this.applyNativeModelIfConnected(session);
			await this.persistSessionMeta(session);
			return { configOptions: this.buildConfigOptions(session) };
		}

		if (configId === FAST_PARAM_ID) {
			if (isBusy(session)) {
				throw RequestError.invalidParams(
					undefined,
					"Cannot change fast mode during an active prompt",
				);
			}
			const fastParameter = getFastParameterForModel(session.modelCatalog, session.modelId);
			if (!fastParameter) {
				throw RequestError.invalidParams(
					undefined,
					"Fast mode is not supported for the current model",
				);
			}
			if (!fastParameter.values.some((option) => option.value === value)) {
				throw RequestError.invalidParams(undefined, `Invalid fast mode: ${value}`);
			}
			const nextModelId = applyFastValue(session.modelCatalog, session.modelId, value);
			if (!nextModelId) {
				throw RequestError.invalidParams(
					undefined,
					`No model variant for fast mode: ${value}`,
				);
			}
			session.modelId = nextModelId;
			session.configuredModelId = nextModelId;
			session.fastValue = value;
			session.configuredFastValue = value;
			this.syncModelParameters(session);
			await this.applyNativeModelIfConnected(session);
			await this.persistSessionMeta(session);
			return { configOptions: this.buildConfigOptions(session) };
		}

		if (configId === THINKING_PARAM_ID) {
			if (isBusy(session)) {
				throw RequestError.invalidParams(
					undefined,
					"Cannot change thinking level during an active prompt",
				);
			}
			const parameterModel = findParameterModelInCatalog(
				session.modelCatalog,
				session.modelId,
			);
			if (!getThinkingParameterForModel(session.modelCatalog, session.modelId)) {
				throw RequestError.invalidParams(
					undefined,
					"Thinking level is not supported for the current model",
				);
			}
			if (!isValidThinkingLevel(parameterModel, value)) {
				throw RequestError.invalidParams(undefined, `Invalid thinking level: ${value}`);
			}
			const nextModelId = applyThinkingValue(session.modelCatalog, session.modelId, value);
			if (!nextModelId) {
				throw RequestError.invalidParams(
					undefined,
					`No model variant for thinking level: ${value}`,
				);
			}
			session.modelId = nextModelId;
			session.configuredModelId = nextModelId;
			session.thinkingLevel = value;
			session.configuredThinkingLevel = value;
			this.syncModelParameters(session);
			await this.applyNativeModelIfConnected(session);
			await this.persistSessionMeta(session);
			return { configOptions: this.buildConfigOptions(session) };
		}

		if (configId === CONTEXT_PARAM_ID) {
			if (isBusy(session)) {
				throw RequestError.invalidParams(
					undefined,
					"Cannot change context window during an active prompt",
				);
			}
			const parameterModel = findParameterModelInCatalog(
				session.modelCatalog,
				session.modelId,
			);
			if (!getContextParameterForModel(session.modelCatalog, session.modelId)) {
				throw RequestError.invalidParams(
					undefined,
					"Context window selection is not supported for the current model",
				);
			}
			if (!isValidContextValue(parameterModel, value)) {
				throw RequestError.invalidParams(undefined, `Invalid context window: ${value}`);
			}
			const nextModelId = applyContextValue(session.modelCatalog, session.modelId, value);
			if (!nextModelId) {
				throw RequestError.invalidParams(
					undefined,
					`No model variant for context window: ${value}`,
				);
			}
			session.modelId = nextModelId;
			session.configuredModelId = nextModelId;
			session.contextValue = value;
			session.configuredContextValue = value;
			this.syncModelParameters(session);
			await this.applyNativeModelIfConnected(session);
			await this.persistSessionMeta(session);
			return { configOptions: this.buildConfigOptions(session) };
		}

		throw RequestError.invalidParams(undefined, `Unknown config option: ${configId}`);
	}

	private async withSessionConfigMutation<T>(
		session: SessionState,
		work: () => Promise<T>,
	): Promise<T> {
		const previous = session.configMutationPromise ?? Promise.resolve();
		const current = previous.catch(() => {}).then(work);
		const drain = current.then(
			() => {},
			() => {},
		);
		session.configMutationPromise = drain;

		try {
			return await current;
		} finally {
			if (session.configMutationPromise === drain) {
				session.configMutationPromise = undefined;
			}
		}
	}

	private async applyNativeModelIfConnected(session: SessionState): Promise<void> {
		if (!session.nativeClient?.alive || !session.backendSessionId || !session.modelId) {
			return;
		}
		if (session.nativeModelId === session.modelId) {
			return;
		}

		try {
			await session.nativeClient.setNativeModel(session.modelId);
			session.nativeModelId = session.modelId;
			if (session.nativeSessionModels) {
				session.nativeSessionModels.currentModelId = session.modelId;
			}
			if (session.fallbackSessionModels) {
				session.fallbackSessionModels.currentModelId = session.modelId;
			}
		} catch (error) {
			session.nativeModelId = undefined;
			this.logger.warn?.(
				"[cursor-acp] Native ACP did not accept model update; will apply on next prompt",
				error,
			);
		}
	}

	async extMethod(
		method: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		if (method === "session/set_model") {
			const response = await this.unstable_setSessionModel(
				params as unknown as LegacySetSessionModelRequest,
			);
			return (response ?? {}) as Record<string, unknown>;
		}
		if (method === "_session/steering") {
			return await this.handleSteeringRequest(method, params);
		}

		throw RequestError.methodNotFound(method);
	}

	async extNotification(_method: string, _params: Record<string, unknown>): Promise<void> {}

	async setSessionMode(params: SetSessionModeRequest): Promise<SetSessionModeResponse> {
		const session = this.requireSession(params.sessionId);
		const modeId = normalizeModeId(params.modeId);
		if (!modeId) {
			throw RequestError.invalidParams(undefined, `Invalid mode: ${params.modeId}`);
		}

		await this.applySessionMode(session, modeId);
		return {};
	}

	async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
		return await this.client.readTextFile(params);
	}

	async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
		return await this.client.writeTextFile(params);
	}

	private async createSession(params: {
		sessionId: string;
		cwd: string;
		additionalDirectories?: string[];
		mcpServers?: NewSessionRequest["mcpServers"];
		initialConfigOptions?: InitialSessionConfigOption[];
		preferredModeId?: SessionModeId;
		preferredModelId?: string;
		preferredThinkingLevel?: string;
		preferredFastValue?: string;
		preferredContextValue?: string;
		preferredBackendSessionId?: string;
		historyPromptPrefix?: string;
		/** Backend chats the session used before; defaults to the preferred backend chat. */
		costChatIds?: string[];
		title?: string;
		warmNativeBackend?: boolean;
	}): Promise<ExtendedNewSessionResponse> {
		const previous = this.sessions[params.sessionId];
		if (previous) {
			// The new state replaces the old one, so a turn of the old one would have no owner.
			await this.stopSession(previous);
		}
		const modeId = params.preferredModeId ?? this.defaultModeId ?? DEFAULT_MODE_ID;
		const configuredModelId = params.preferredModelId ?? this.defaultModelId;
		const configuredThinkingLevel = params.preferredThinkingLevel ?? this.defaultThinkingLevel;
		const configuredFastValue = params.preferredFastValue ?? this.defaultFastValue;
		const configuredContextValue = params.preferredContextValue ?? this.defaultContextValue;
		const session: SessionState = {
			sessionId: params.sessionId,
			cwd: params.cwd,
			workspaceRoots: await this.resolveSessionWorkspaceRoots(
				params.cwd,
				params.additionalDirectories,
			),
			mcpServers: params.mcpServers,
			modeId,
			modelId: configuredModelId,
			configuredModelId,
			configuredThinkingLevel,
			configuredFastValue,
			configuredContextValue,
			lastAgentModeId: isAgentSessionMode(modeId) ? modeId : "auto-review",
			cancelled: false,
			cancelGeneration: 0,
			nativeAvailableCommands: [],
			customSlashCommands: [],
			customSkills: [],
			notificationsReady: false,
			pendingNotifications: [],
			backendSessionId: params.preferredBackendSessionId,
			pendingNativeSessionId: params.preferredBackendSessionId,
			historyPromptPrefix: params.historyPromptPrefix,
			costChatIds: new Set(
				params.costChatIds ??
					(params.preferredBackendSessionId ? [params.preferredBackendSessionId] : []),
			),
			chatCosts: new Map(),
			title: params.title,
		};

		this.sessions[session.sessionId] = session;

		await this.loadSessionSlashExtensions(session);
		const fallbackModels = await this.getAvailableModels(session);
		session.fallbackSessionModels = fallbackModels;
		if (params.initialConfigOptions?.length) {
			await this.applyInitialConfigOptions(session, params.initialConfigOptions);
			if (session.modelId) {
				fallbackModels.currentModelId = session.modelId;
			}
		}
		await this.emitOrQueueNotification(session, {
			sessionId: session.sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: this.availableCommandsForSession(session),
			},
		});
		if (params.warmNativeBackend) {
			this.startNativeBackendWarmup(session);
		}
		session.notificationsReady = true;
		setTimeout(() => {
			void this.flushPendingNotifications(session).catch((error: unknown) => {
				this.logger.warn?.("[cursor-acp] Unable to flush queued notifications", error);
			});
		}, 0);

		return {
			sessionId: session.sessionId,
			models: session.nativeSessionModels ?? fallbackModels,
			modes: availableModes(session.modeId),
			configOptions: this.buildConfigOptions(
				session,
				session.nativeSessionModels ?? fallbackModels,
			),
		};
	}

	private validateInitialConfigOptions(options: InitialSessionConfigOption[] | undefined): void {
		if (!options?.length) {
			return;
		}
		const seen = new Set<string>();
		for (const option of options) {
			if (!option || typeof option.configId !== "string" || option.configId.length === 0) {
				throw RequestError.invalidParams(
					undefined,
					"Initial config option requires a non-empty configId",
				);
			}
			if (seen.has(option.configId)) {
				throw RequestError.invalidParams(
					{ configId: option.configId },
					`Duplicate initial config option: ${option.configId}`,
				);
			}
			seen.add(option.configId);
		}
	}

	/**
	 * Applies initial `configOptions` in list order, ignoring unknown IDs, mismatched types,
	 * and disallowed values as required by ACP `session/options`.
	 */
	private async applyInitialConfigOptions(
		session: SessionState,
		options: InitialSessionConfigOption[],
	): Promise<void> {
		let changed = false;
		for (const entry of options) {
			const currentOptions = this.buildConfigOptions(session);
			const target = currentOptions.find((opt) => opt.id === entry.configId);
			if (!target) {
				continue;
			}
			const isBoolEntry = "type" in entry && entry.type === "boolean";
			if (target.type === "boolean") {
				if (!isBoolEntry || typeof entry.value !== "boolean") {
					continue;
				}
			} else {
				if (isBoolEntry || typeof entry.value !== "string") {
					continue;
				}
				const allowedValues = target.options.flatMap((opt) =>
					"options" in opt ? opt.options.map((nested) => nested.value) : [opt.value],
				);
				if (!allowedValues.includes(entry.value)) {
					continue;
				}
			}
			const value = String(entry.value);
			try {
				await this.setSessionConfigOptionLocked(session, entry.configId, value);
				changed = true;
			} catch {
				// Per ACP spec, disallowed initial values are ignored instead of failing setup.
			}
		}
		if (changed) {
			await this.persistSessionMeta(session);
		}
	}

	private async resolveSessionWorkspaceRoots(
		cwd: string,
		additionalDirectories: string[] | undefined,
	): Promise<string[]> {
		try {
			return await resolveWorkspaceRoots(cwd, additionalDirectories);
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to find workspace roots", error);
			return [cwd, ...(additionalDirectories ?? [])];
		}
	}

	private async loadSessionSlashExtensions(session: SessionState): Promise<void> {
		const [customSlashCommands, customSkills] = await Promise.allSettled([
			loadCustomSlashCommands(session.cwd),
			loadCustomSkills(session.cwd),
		]);

		if (customSlashCommands.status === "fulfilled") {
			session.customSlashCommands = customSlashCommands.value;
		} else {
			this.logger.warn?.(
				"[cursor-acp] Unable to load custom slash commands",
				customSlashCommands.reason,
			);
			await this.emitNotice(
				session,
				"warning",
				"Custom slash commands not loaded",
				errorMessage(customSlashCommands.reason),
			);
		}

		if (customSkills.status === "fulfilled") {
			session.customSkills = customSkills.value;
		} else {
			this.logger.warn?.("[cursor-acp] Unable to load custom skills", customSkills.reason);
			await this.emitNotice(
				session,
				"warning",
				"Custom skills not loaded",
				errorMessage(customSkills.reason),
			);
		}
	}

	private startNativeBackendWarmup(session: SessionState): void {
		if (session.nativeClient?.alive || session.nativeStartPromise) {
			return;
		}

		session.nativeStartPromise = this.maybeWarmNativeBackendOnSessionCreate(session).finally(
			() => {
				session.nativeStartPromise = undefined;
			},
		);
	}

	private async maybeWarmNativeBackendOnSessionCreate(session: SessionState): Promise<void> {
		try {
			const status = await this.auth.status();
			if (!status.loggedIn) {
				return;
			}
		} catch (error) {
			this.logger.warn?.(
				"[cursor-acp] Unable to determine auth status during session creation",
				error,
			);
			return;
		}

		try {
			await this.createBackend(session);
		} catch (error) {
			this.logger.warn?.(
				"[cursor-acp] Unable to warm native ACP backend during session creation",
				error,
			);
		}
	}

	private extractRequestedInitialMode(params: NewSessionRequest): SessionModeId | undefined {
		return pickNormalizedModeId(...modeCandidatesFrom(looseSessionDefaults(params)));
	}

	private extractRequestedInitialModel(params: NewSessionRequest): string | undefined {
		return pickNormalizedModelId(...modelCandidatesFrom(looseSessionDefaults(params)));
	}

	private extractRequestedInitialThinking(params: NewSessionRequest): string | undefined {
		return pickParameterValue(...thinkingCandidatesFrom(looseSessionDefaults(params)));
	}

	private extractRequestedInitialFast(params: NewSessionRequest): string | undefined {
		return pickParameterValue(...fastCandidatesFrom(looseSessionDefaults(params)));
	}

	private extractRequestedInitialContext(params: NewSessionRequest): string | undefined {
		return pickParameterValue(...contextCandidatesFrom(looseSessionDefaults(params)));
	}

	private extractInitializeDefaults(request: InitializeRequest): {
		modeId?: SessionModeId;
		modelId?: string;
		thinkingLevel?: string;
		fastValue?: string;
		contextValue?: string;
	} {
		const raw = request as ExtendedInitializeRequest;

		return {
			modeId: pickNormalizedModeId(
				...modeCandidatesFrom(raw),
				...modeCandidatesFrom(raw.clientCapabilities?._meta ?? {}),
			),
			modelId: pickNormalizedModelId(
				...modelCandidatesFrom(raw),
				...modelCandidatesFrom(raw.clientCapabilities?._meta ?? {}),
			),
			thinkingLevel: pickParameterValue(
				...thinkingCandidatesFrom(raw),
				...thinkingCandidatesFrom(raw.clientCapabilities?._meta ?? {}),
			),
			fastValue: pickParameterValue(
				...fastCandidatesFrom(raw),
				...fastCandidatesFrom(raw.clientCapabilities?._meta ?? {}),
			),
			contextValue: pickParameterValue(
				...contextCandidatesFrom(raw),
				...contextCandidatesFrom(raw.clientCapabilities?._meta ?? {}),
			),
		};
	}

	private async createBackend(
		session: SessionState,
		options?: { loadNativeSessionId?: string },
	): Promise<void> {
		const requestedModelId = session.modelId;
		const nativeClient = this.createNativeClient(
			{
				clientCapabilities: this.clientCapabilities,
				command: this.nativeCommand,
				cwd: session.cwd,
				logger: this.logger,
				mcpServers: session.mcpServers,
				modelId: session.modelId,
			},
			{
				onSessionUpdate: async (notification) => {
					await this.handleNativeSessionUpdate(session, notification);
				},
				onRequestPermission: async (request) => {
					return await this.handleNativePermissionRequest(session, request);
				},
				onExtMethod: async (method, params) => {
					return await this.client.extMethod(
						method,
						this.rewriteNativeExtensionParams(session, params),
					);
				},
				onExtNotification: async (method, params) => {
					await this.client.extNotification(
						method,
						this.rewriteNativeExtensionParams(session, params),
					);
				},
				onReadTextFile: async (request) => await this.client.readTextFile(request),
				onWriteTextFile: async (request) => await this.client.writeTextFile(request),
				onUnexpectedClose: (error) => {
					if (session.nativeClient === nativeClient) {
						session.nativeClient = undefined;
						session.backendSessionId = undefined;
						session.nativeModelId = undefined;
					}
					this.logger.error("[cursor-acp] native ACP backend closed", error);
					void this.emitNotice(
						session,
						"warning",
						"Cursor backend stopped unexpectedly",
						`${error.message}. The adapter starts a new backend on the next request.`,
					);
				},
			},
		);

		session.nativeClient = nativeClient;

		const loadId = options?.loadNativeSessionId ?? session.pendingNativeSessionId;

		if (loadId) {
			try {
				const loaded = await nativeClient.loadSessionBackend(loadId);
				if (!this.isCurrentNativeClient(session, nativeClient)) {
					await nativeClient.close();
					return;
				}
				session.backendSessionId = loadId;
				session.pendingNativeSessionId = undefined;
				session.nativeModelId = requestedModelId;
				await this.applyNativeSessionModelsAndModes(session, loaded);
				session.nativeLoadSucceeded = true;
			} catch (error) {
				if (!this.isCurrentNativeClient(session, nativeClient)) {
					return;
				}
				this.logger.warn?.(
					"[cursor-acp] Native session/load failed; starting a new native session",
					error,
				);
				await this.emitNotice(
					session,
					"warning",
					"Cursor session not restored",
					`${errorMessage(error)}. The adapter started a new Cursor session, so earlier context can be missing.`,
				);
				session.nativeLoadSucceeded = false;
				const response = await nativeClient.createSessionBackend();
				if (!this.isCurrentNativeClient(session, nativeClient)) {
					await nativeClient.close();
					return;
				}
				session.backendSessionId = response.sessionId;
				session.pendingNativeSessionId = undefined;
				session.nativeModelId = requestedModelId;
				await this.applyNativeSessionModelsAndModes(session, response);
			}
		} else {
			const response = await nativeClient.createSessionBackend();
			if (!this.isCurrentNativeClient(session, nativeClient)) {
				await nativeClient.close();
				return;
			}
			session.backendSessionId = response.sessionId;
			session.pendingNativeSessionId = undefined;
			session.nativeModelId = requestedModelId;
			await this.applyNativeSessionModelsAndModes(session, response);
		}

		try {
			await this.persistSessionMeta(session);
		} catch (error) {
			this.logger.error("[cursor-acp] Failed to record session meta", error);
		}

		await this.applyNativeModeAfterConnect(session, nativeClient);
	}

	private isCurrentNativeClient(
		session: SessionState,
		nativeClient: NativeSessionBackend,
	): boolean {
		return session.nativeClient === nativeClient && nativeClient.alive;
	}

	private async applyNativeSessionModelsAndModes(
		session: SessionState,
		loaded: {
			models?: LegacySessionModels;
			modes?: NewSessionResponse["modes"];
		},
	): Promise<void> {
		if (loaded.models) {
			let listedModels: CursorModelDescriptor[] = [];
			try {
				listedModels = await this.runner.listModels();
			} catch (error) {
				this.logger.warn?.("[cursor-acp] Unable to refresh the full model list", error);
			}

			const modelCatalog = withCliModelParameters(
				mergeModelCatalogs(
					listedModels.length > 0
						? listedModels
						: loaded.models.availableModels.map((model) => ({
								modelId: normalizeModelId(model.modelId),
								name: model.name,
								current: loaded.models?.currentModelId === model.modelId,
							})),
					session.modelCatalog,
				),
			);
			session.modelCatalog = modelCatalog;

			const availableModels =
				modelCatalog.length > 0
					? modelCatalog.map((model) => ({
							modelId: model.modelId,
							name: this.modelDisplayName(model.modelId, model.name),
							description: this.modelHoverDescription(model.modelId, model.name),
						}))
					: [
							...new Map(
								(loaded.models.availableModels ?? []).map((model) => {
									const normalizedModelId = normalizeModelId(model.modelId);
									return [
										normalizedModelId,
										{
											modelId: normalizedModelId,
											name: this.modelDisplayName(
												normalizedModelId,
												model.name,
											),
											description: this.modelHoverDescription(
												normalizedModelId,
												model.description ?? model.name,
											),
										},
									];
								}),
							).values(),
						];

			const resolvedConfiguredModelId = resolveModelId(
				session.configuredModelId,
				modelCatalog,
			);
			if (resolvedConfiguredModelId) {
				session.configuredModelId = resolvedConfiguredModelId;
			}
			const resolvedSessionModelId = resolveModelId(session.modelId, modelCatalog);
			const resolvedNativeCurrentModelId = resolveModelId(
				loaded.models.currentModelId,
				modelCatalog,
			);

			const currentModelId =
				resolvedConfiguredModelId ??
				resolvedNativeCurrentModelId ??
				modelCatalog.find((model) => model.current)?.modelId ??
				resolvedSessionModelId ??
				availableModels[0]?.modelId;

			session.nativeSessionModels = {
				...loaded.models,
				currentModelId,
				availableModels,
			};
			if (currentModelId) {
				session.modelId = currentModelId;
			}
			this.syncModelParameters(session);
			if (session.nativeSessionModels && session.modelId) {
				session.nativeSessionModels.currentModelId = session.modelId;
			}
		}

		if (loaded.modes?.currentModeId) {
			if (
				loaded.modes.currentModeId !== "agent" ||
				(session.modeId !== "ask" && session.modeId !== "plan")
			) {
				const translated = this.translateNativeMode(session, loaded.modes.currentModeId);
				session.modeId = translated;
				if (isAgentSessionMode(translated)) {
					session.lastAgentModeId = translated;
				}
			}
		}
	}

	private async applyNativeModeAfterConnect(
		session: SessionState,
		nativeClient: NativeSessionBackend,
	): Promise<void> {
		if (session.modeId === "ask" || session.modeId === "plan") {
			const nativeMode = this.modeToNativeMode(session.modeId);
			if (session.appliedNativeModeId === nativeMode) {
				return;
			}
			await nativeClient.setNativeMode(nativeMode);
			session.appliedNativeModeId = nativeMode;
		}
	}

	private buildResumeResponse(
		session: SessionState,
		fallback: ExtendedNewSessionResponse,
	): ExtendedResumeSessionResponse {
		const models = session.nativeSessionModels ?? fallback.models;
		return {
			models,
			modes: availableModes(session.modeId),
			configOptions: this.buildConfigOptions(session, models),
		};
	}

	/** Sends the stored history now, also while other session updates wait for a response. */
	private async replayStoredSessionHistory(
		session: SessionState,
		filePath: string,
	): Promise<void> {
		await replaySessionHistory({
			sessionId: session.sessionId,
			filePath,
			sendNotification: async (notification) => {
				await this.client.sessionUpdate(notification);
			},
		});
	}

	private async withDeferredSessionNotifications<T>(
		session: SessionState,
		work: () => Promise<T>,
	): Promise<T> {
		if (!session.notificationsReady) {
			return await work();
		}

		session.notificationsReady = false;
		try {
			return await work();
		} finally {
			session.notificationsReady = true;
			setTimeout(() => {
				void this.flushPendingNotifications(session).catch((error: unknown) => {
					this.logger.warn?.("[cursor-acp] Unable to flush queued notifications", error);
				});
			}, 0);
		}
	}

	private async ensureBackend(session: SessionState): Promise<void> {
		if (session.nativeStartPromise) {
			await session.nativeStartPromise;
			if (session.nativeClient?.alive) {
				if (!session.modelId || session.nativeModelId === session.modelId) {
					return;
				}
				await this.applyNativeModelIfConnected(session);
				return;
			}
		}

		if (session.nativeClient?.alive) {
			if (session.modelId && session.nativeModelId !== session.modelId) {
				await this.applyNativeModelIfConnected(session);
			}
			return;
		}

		await this.createBackend(session, {
			loadNativeSessionId: session.pendingNativeSessionId,
		});
	}

	private async restartBackend(session: SessionState): Promise<void> {
		if (session.activePrompt) {
			throw RequestError.invalidParams(
				undefined,
				"Cannot restart backend during an active prompt",
			);
		}

		session.nativeStartPromise = undefined;
		await session.nativeClient?.close();
		session.nativeClient = undefined;
		session.backendSessionId = undefined;
		session.nativeModelId = undefined;
		await this.createBackend(session);
	}

	private async getAvailableModels(session: SessionState) {
		let listed: CursorModelDescriptor[] = [];
		try {
			listed = await this.runner.listModels();
		} catch (error) {
			this.logger.error("[cursor-acp] Unable to list models", error);
			await this.emitNotice(
				session,
				"warning",
				"Model list not refreshed",
				errorMessage(error),
			);
		}

		listed = withCliModelParameters(mergeModelCatalogs(listed, session.modelCatalog));
		session.modelCatalog = listed;

		const configuredModelId = resolveModelId(session.configuredModelId, listed);
		if (configuredModelId) {
			session.configuredModelId = configuredModelId;
			session.modelId = configuredModelId;
		} else {
			session.modelId = resolveModelId(session.modelId, listed);
		}

		const availableModels = listed.map((model) => ({
			modelId: model.modelId,
			name: model.name,
			description: this.modelHoverDescription(model.modelId, model.name),
		}));

		const hasSelectedModel =
			typeof session.modelId === "string" &&
			listed.some((model) => model.modelId === session.modelId);
		if (!hasSelectedModel && !configuredModelId) {
			session.modelId = listed.find((model) => model.current)?.modelId ?? listed[0]?.modelId;
		}

		this.syncModelParameters(session);

		return {
			availableModels,
			currentModelId: session.modelId ?? "auto",
		};
	}

	private buildConfigOptions(
		session: SessionState,
		models: LegacySessionModels | undefined = session.nativeSessionModels ??
			session.fallbackSessionModels,
	): SessionConfigOption[] {
		const modeState = availableModes(session.modeId);
		const configOptions: SessionConfigOption[] = [
			{
				id: "mode",
				name: "Mode",
				description: "Session mode",
				category: "mode",
				type: "select",
				currentValue: modeState.currentModeId,
				options: modeState.availableModes.map((mode) => ({
					value: mode.id,
					name: mode.name,
					description: mode.description,
				})),
			},
		];

		if (models) {
			configOptions.push({
				id: "model",
				name: "Model",
				description: "AI model to use",
				category: "model",
				type: "select",
				currentValue: session.modelId ?? models.currentModelId,
				options: models.availableModels.map((model) => ({
					value: model.modelId,
					name: withMaxModeLabel(
						model.name,
						modelRequiresMaxMode(session.modelCatalog, model.modelId),
					),
					description: model.description ?? undefined,
				})),
			});
			const requiresMaxMode = (parameterId: string, value: string) =>
				parameterValueRequiresMaxMode(
					session.modelCatalog,
					session.modelId,
					parameterId,
					value,
				);

			const fastParameter = getFastParameterForModel(session.modelCatalog, session.modelId);
			if (fastParameter && session.fastValue) {
				const common = {
					id: FAST_PARAM_ID,
					name: fastParameter.displayName ?? "Fast",
					description: "Fast response variant for the selected model",
					category: "model_config",
				} as const;
				const booleanShaped =
					fastParameter.values.length === 2 &&
					fastParameter.values.some((value) => value.value === "true") &&
					fastParameter.values.some((value) => value.value === "false");
				if (
					booleanShaped &&
					this.clientCapabilities?.session?.configOptions?.boolean != null
				) {
					configOptions.push({
						...common,
						type: "boolean",
						currentValue: session.fastValue === "true",
					});
				} else {
					configOptions.push({
						...common,
						type: "select",
						currentValue: session.fastValue,
						options: fastParameter.values.map((value) => ({
							value: value.value,
							name: withMaxModeLabel(
								formatFastParameterOptionName(value.value, value.displayName),
								requiresMaxMode(FAST_PARAM_ID, value.value),
							),
						})),
					});
				}
			}

			const thinkingParameter = getThinkingParameterForModel(
				session.modelCatalog,
				session.modelId,
			);
			if (thinkingParameter && session.thinkingLevel) {
				const common = {
					id: THINKING_PARAM_ID,
					name: thinkingParameter.displayName ?? "Thinking",
					description: "Thinking or reasoning level for the selected model",
					category: "thought_level",
				} as const;
				const booleanShaped =
					thinkingParameter.values.length === 2 &&
					thinkingParameter.values.some((value) => value.value === "true") &&
					thinkingParameter.values.some((value) => value.value === "false");
				if (
					booleanShaped &&
					this.clientCapabilities?.session?.configOptions?.boolean != null
				) {
					configOptions.push({
						...common,
						type: "boolean",
						currentValue: session.thinkingLevel === "true",
					});
				} else {
					configOptions.push({
						...common,
						type: "select",
						currentValue: session.thinkingLevel,
						options: thinkingParameter.values.map((value) => ({
							value: value.value,
							name: withMaxModeLabel(
								value.displayName ?? value.value,
								requiresMaxMode(thinkingParameter.id, value.value),
							),
						})),
					});
				}
			}

			const contextParameter = getContextParameterForModel(
				session.modelCatalog,
				session.modelId,
			);
			if (contextParameter && session.contextValue) {
				configOptions.push({
					id: CONTEXT_PARAM_ID,
					name: contextParameter.displayName ?? "Context",
					description: "Maximum context window for the selected model",
					category: "model_config",
					type: "select",
					currentValue: session.contextValue,
					options: contextParameter.values.map((value) => ({
						value: value.value,
						name: withMaxModeLabel(
							value.displayName ?? value.value,
							requiresMaxMode(CONTEXT_PARAM_ID, value.value),
						),
					})),
				});
			}
		}

		return configOptions;
	}

	private syncModelParameters(session: SessionState): void {
		this.syncFastValueForModel(session);

		let nextModelId = session.modelId;
		if (session.configuredContextValue) {
			nextModelId =
				applyContextValue(
					session.modelCatalog,
					nextModelId,
					session.configuredContextValue,
				) ?? nextModelId;
		}
		if (session.configuredFastValue) {
			nextModelId =
				applyFastValue(session.modelCatalog, nextModelId, session.configuredFastValue) ??
				nextModelId;
		}
		if (session.configuredThinkingLevel) {
			nextModelId =
				applyThinkingValue(
					session.modelCatalog,
					nextModelId,
					session.configuredThinkingLevel,
				) ?? nextModelId;
		}
		if (nextModelId && nextModelId !== session.modelId) {
			session.modelId = nextModelId;
			session.configuredModelId = nextModelId;
		}
		this.syncFastValueForModel(session);
		this.syncThinkingLevelForModel(session);
		this.syncContextValueForModel(session);
	}

	private syncContextValueForModel(session: SessionState): void {
		const parameterModel = findParameterModelInCatalog(session.modelCatalog, session.modelId);
		if (!getContextParameterForModel(session.modelCatalog, session.modelId)) {
			session.contextValue = undefined;
			return;
		}

		const inferred = inferContextValueFromModelId(session.modelCatalog, session.modelId);
		const resolved = isValidContextValue(parameterModel, session.configuredContextValue)
			? session.configuredContextValue
			: ((inferred && isValidContextValue(parameterModel, inferred) ? inferred : undefined) ??
				resolveDefaultContextValue(parameterModel));
		session.contextValue = resolved;
		if (
			session.configuredContextValue &&
			!isValidContextValue(parameterModel, session.configuredContextValue)
		) {
			session.configuredContextValue = resolved;
		}
	}

	private syncThinkingLevelForModel(session: SessionState): void {
		const parameterModel = findParameterModelInCatalog(session.modelCatalog, session.modelId);
		const thinkingParameter = getThinkingParameterForModel(
			session.modelCatalog,
			session.modelId,
		);
		if (!thinkingParameter) {
			session.thinkingLevel = undefined;
			return;
		}

		const inferred = inferThinkingValueFromModelId(session.modelCatalog, session.modelId);
		const resolved = isValidThinkingLevel(parameterModel, session.configuredThinkingLevel)
			? session.configuredThinkingLevel
			: ((inferred && isValidThinkingLevel(parameterModel, inferred)
					? inferred
					: undefined) ?? resolveDefaultThinkingLevel(parameterModel));
		session.thinkingLevel = resolved;
		if (
			session.configuredThinkingLevel &&
			!isValidThinkingLevel(parameterModel, session.configuredThinkingLevel)
		) {
			session.configuredThinkingLevel = resolved;
		}
	}

	private syncFastValueForModel(session: SessionState): void {
		const parameterModel = findParameterModelInCatalog(session.modelCatalog, session.modelId);
		const fastParameter = getFastParameterForModel(session.modelCatalog, session.modelId);
		if (!fastParameter) {
			session.fastValue = undefined;
			return;
		}

		const inferred = inferFastValueFromModelId(session.modelCatalog, session.modelId);
		const resolved =
			parameterModel && isValidFastValue(parameterModel, session.configuredFastValue)
				? session.configuredFastValue
				: ((inferred && fastParameter.values.some((value) => value.value === inferred)
						? inferred
						: undefined) ?? resolveDefaultFastValue(parameterModel));
		session.fastValue = resolved;
		if (
			session.configuredFastValue &&
			parameterModel &&
			!isValidFastValue(parameterModel, session.configuredFastValue)
		) {
			session.configuredFastValue = resolved;
		}
	}

	private modelHoverDescription(modelId: string, baseDescription: string): string {
		return `${baseDescription} (id: ${modelId})`;
	}

	private modelDisplayName(_modelId: string, name: string): string {
		return name;
	}

	private async summarizeSession(session: SessionState): Promise<string> {
		if (!this.runner.summarizeChat) {
			return "Conversation summarization is not available in this session.";
		}
		if (!session.backendSessionId) {
			return "Nothing to summarize yet. Send a message first.";
		}
		await this.requireLogin();
		const modeSettings = this.modeToRunnerOptions(session, false);
		try {
			const result = await this.runner.summarizeChat({
				backendSessionId: session.backendSessionId,
				workspace: session.cwd,
				workspaceRoots: session.workspaceRoots,
				modelId: session.modelId,
				modelCatalog: session.modelCatalog,
				thinkingLevel: session.thinkingLevel,
				fastValue: session.fastValue,
				contextValue: session.contextValue,
				mcpServers: session.mcpServers,
				reviewPolicy: modeSettings.reviewPolicy,
				onEvent: async (event) => {
					await this.handleSummaryEvent(session, event);
				},
			});
			session.contextTokensUsed = undefined;
			if (result.summary?.trim()) {
				return result.fallback
					? `Conversation trimmed.\n\n${result.summary.trim()}`
					: `Conversation summarized.\n\n${result.summary.trim()}`;
			}
			return result.fallback
				? "Conversation trimmed to free context."
				: "Conversation summarized to free context.";
		} catch (error) {
			return `Unable to summarize conversation: ${errorMessage(error)}`;
		}
	}

	private async handleSummaryEvent(
		session: SessionState,
		event: CursorStreamEvent,
	): Promise<void> {
		const supportsCompaction = this.clientCapabilities?.session?.compaction != null;
		if (event.type === "summary_text" && typeof event.text === "string" && event.text) {
			if (!supportsCompaction) {
				return;
			}
			session.activeCompactionId ??= randomUUID();
			await this.client.sessionUpdate({
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "compaction_summary_chunk",
					compactionId: session.activeCompactionId,
					content: { type: "text", text: event.text },
				},
			});
			return;
		}
		if (event.type !== "summary" || typeof event.status !== "string") {
			return;
		}

		if (event.status === "running") {
			const compactionId = randomUUID();
			session.activeCompactionId = compactionId;
			if (supportsCompaction) {
				await this.client.sessionUpdate({
					sessionId: session.sessionId,
					update: {
						sessionUpdate: "compaction_update",
						compactionId,
						status: "in_progress",
					},
				});
			} else {
				await this.emitNotice(session, "info", "Compacting conversation");
			}
			return;
		}

		const compactionId = session.activeCompactionId ?? randomUUID();
		session.activeCompactionId = undefined;
		if (event.status === "completed") {
			if (supportsCompaction) {
				await this.client.sessionUpdate({
					sessionId: session.sessionId,
					update: {
						sessionUpdate: "compaction_update",
						compactionId,
						status: "completed",
					},
				});
			} else {
				await this.emitNotice(
					session,
					"info",
					event.fallback ? "Conversation trimmed" : "Conversation compacted",
				);
			}
			return;
		}

		if (event.status === "error") {
			if (supportsCompaction) {
				await this.client.sessionUpdate({
					sessionId: session.sessionId,
					update: {
						sessionUpdate: "compaction_update",
						compactionId,
						status: "failed",
						error: "Conversation summarization failed",
					},
				});
			} else {
				await this.emitNotice(session, "warning", "Conversation compaction failed");
			}
		}
	}

	private modeToRunnerOptions(
		session: SessionState,
		forceRetry: boolean,
	): {
		modeId?: "plan" | "ask";
		reviewPolicy: "auto-review" | "run-everything";
	} {
		if (forceRetry) {
			return { reviewPolicy: "run-everything" };
		}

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
				unreachable(session.modeId, this.logger);
		}
	}

	private async ensureLegacyBackendSessionId(session: SessionState): Promise<void> {
		if (session.backendSessionId) {
			return;
		}

		try {
			session.backendSessionId = await this.runner.createChat();
			await this.persistSessionMeta(session);
		} catch (error) {
			this.logger.error(
				"[cursor-acp] create-chat failed, using lazy backend session binding",
				error,
			);
		}
	}

	private async runPromptAttempt(
		session: SessionState,
		turn: PromptTurn,
		promptText: string,
		images: RunPromptOptions["images"],
		forceRetry: boolean,
	): Promise<PromptAttemptResult> {
		const rejectedToolCalls: RejectedToolCall[] = [];
		const toolUseCache: Record<string, CachedToolUse> = {};
		const streamedShellOutput = new Set<string>();
		const modeSettings = this.modeToRunnerOptions(session, forceRetry);
		let usage: Usage | undefined;
		let toolsRan = false;

		await this.ensureLegacyBackendSessionId(session);

		turn.reply.endStep();
		const run = this.runner.startPrompt({
			workspace: session.cwd,
			workspaceRoots: session.workspaceRoots,
			backendSessionId: session.backendSessionId,
			prompt: (session.historyPromptPrefix ?? "") + promptText,
			newChatPromptPrefix: nestedWorkspaceSkillsPrompt(session.customSkills, session.cwd),
			images,
			modelId: session.modelId,
			modeId: modeSettings.modeId,
			reviewPolicy: modeSettings.reviewPolicy,
			modelCatalog: session.modelCatalog,
			thinkingLevel: session.thinkingLevel,
			fastValue: session.fastValue,
			contextValue: session.contextValue,
			mcpServers: session.mcpServers,
			onEvent: async (event) => {
				if (event.type === "tool_call") {
					toolsRan = true;
					turn.reply.endStep();
				}
				// Any model output means the model received the history; a retry must not resend it.
				if (
					event.type !== "system" &&
					event.type !== "result" &&
					event.type !== "connection_state"
				) {
					session.historyPromptPrefix = undefined;
				}
				if (event.type === "connection_state") {
					if (event.state === "reconnecting") {
						const attempt = typeof event.attempt === "number" ? event.attempt : 1;
						await this.emitNotice(
							session,
							"warning",
							"Cursor connection interrupted",
							`Reconnecting to Cursor (attempt ${attempt}).`,
						);
					} else if (event.state === "connected") {
						await this.emitNotice(session, "info", "Cursor connection restored");
					}
					return;
				}
				if (event.type === "summary" || event.type === "summary_text") {
					await this.handleSummaryEvent(session, event);
					return;
				}
				if (
					event.type === "system" &&
					event.subtype === "init" &&
					typeof event.missing_session_id === "string"
				) {
					await this.emitNotice(
						session,
						"warning",
						"Cursor session not restored",
						"The saved Cursor agent was not found. The adapter started a new Cursor agent, so earlier context is missing.",
					);
				}
				const modelCallContextTokens = modelCallContextTokensFromEvent(event);
				if (modelCallContextTokens !== undefined) {
					session.contextTokensUsed = Math.round(modelCallContextTokens);
					await this.emitUsageUpdate(session);
					return;
				}
				const turnUsage = turnUsageFromEvent(event);
				if (turnUsage) {
					usage = addAcpUsage(usage, toAcpUsage(turnUsage.usage));
					session.contextTokensUsed = estimateContextTokens(
						turnUsage,
						session.contextTokensUsed,
					);
					await this.emitUsageUpdate(session);
					return;
				}

				const mapped = mapCursorEventToAcp(event, {
					sessionId: session.sessionId,
					toolUseCache,
					logger: this.logger,
					terminalOutput: terminalOutputMode(this.clientCapabilities?._meta),
					streamedShellOutput,
					supportsPlanUpdate: this.clientCapabilities?.plan != null,
				});

				if (mapped.backendSessionId) {
					session.costChatIds.add(mapped.backendSessionId);
					if (mapped.backendSessionId !== session.backendSessionId) {
						session.backendSessionId = mapped.backendSessionId;
						await this.persistSessionMeta(session);
					}
				}

				if (mapped.currentModeId) {
					const translated = normalizeModeId(mapped.currentModeId);
					if (translated) {
						this.setSessionModeState(session, translated);
						await this.persistSessionMeta(session);
					}
				}

				if (mapped.rejectedToolCall) {
					rejectedToolCalls.push(mapped.rejectedToolCall);
				}

				for (const notification of mapped.notifications) {
					await this.client.sessionUpdate(withReplyMessageId(notification, turn.reply));
				}

				if (this.clientCapabilities?.subagents != null) {
					session.subagents ??= new SubagentTracker(session.sessionId);
					for (const notification of session.subagents.handleEvent(event)) {
						await this.client.sessionUpdate(notification);
					}
				}
			},
		});

		session.activeRun = run;

		let completed: RunPromptResult;
		try {
			completed = await run.completed;
		} catch (error) {
			await this.endRun(session, turn);
			if (session.cancelled) {
				return { stopReason: "cancelled", rejectedToolCalls, usage };
			}
			throw new CursorRunError(failureFromThrown(error), toolsRan);
		}
		await this.endRun(session, turn);
		if (session.cancelled) {
			return { stopReason: "cancelled", rejectedToolCalls, usage };
		}

		const resultEvent = completed.resultEvent;
		if (!resultEvent) {
			throw RequestError.internalError(undefined, "Cursor did not emit a result event");
		}

		const subtype = typeof resultEvent.subtype === "string" ? resultEvent.subtype : "";
		const isError = resultEvent.is_error === true;
		if (isError && subtype !== "transport_error" && rejectedToolCalls.length > 0) {
			return { stopReason: "end_turn", rejectedToolCalls, usage };
		}

		if (subtype === "success" && !isError) {
			session.historyPromptPrefix = undefined;
			return { stopReason: "end_turn", rejectedToolCalls, usage };
		}

		if (
			subtype.includes("max_turn") ||
			subtype.includes("max_budget") ||
			subtype.includes("max_structured")
		) {
			return { stopReason: "max_turn_requests", rejectedToolCalls, usage };
		}

		throw new CursorRunError(failureFromResultEvent(resultEvent), toolsRan);
	}

	/** Clears the run of the session, after it has ended, and settles what depended on it. */
	private async endRun(session: SessionState, turn: PromptTurn): Promise<void> {
		session.activeRun = undefined;
		await this.finishUnclosedCompaction(session);
		await this.stopRunningSubagents(session);
		await this.settlePendingSteers(turn);
	}

	private async finishUnclosedCompaction(session: SessionState): Promise<void> {
		const compactionId = session.activeCompactionId;
		if (!compactionId) {
			return;
		}
		session.activeCompactionId = undefined;
		if (this.clientCapabilities?.session?.compaction == null) {
			return;
		}
		try {
			await this.client.sessionUpdate({
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "compaction_update",
					compactionId,
					status: session.cancelled ? "cancelled" : "failed",
				},
			});
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to finish compaction update", error);
		}
	}

	/**
	 * Retries a rate-limited or interrupted run with backoff. Once a failed attempt has run
	 * tools, later attempts ask the model to continue instead of resending the prompt.
	 */
	private async runPromptAttemptWithRetries(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
		forceRetry: boolean,
	): Promise<PromptAttemptResult> {
		let toolsRan = false;
		for (let retries = 0; ; retries++) {
			const attemptPrompt = toolsRan ? continuationPrompt(message.text) : message.text;
			try {
				return await this.runPromptAttempt(
					session,
					turn,
					attemptPrompt,
					message.images,
					forceRetry,
				);
			} catch (error) {
				if (!(error instanceof CursorRunError)) {
					throw error;
				}
				toolsRan ||= error.toolsRan;
				const delayMs = this.promptRetryDelaysMs[retries];
				if (!error.failure.retryable || delayMs === undefined) {
					throw await this.reportRunFailure(session, error, toolsRan, retries);
				}
				if (!(await this.waitBeforeRetry(session, error, delayMs, retries))) {
					return { stopReason: "cancelled", rejectedToolCalls: [] };
				}
			}
		}
	}

	/** Resolves `false` when `session/cancel` interrupts the wait. */
	private async waitBeforeRetry(
		session: SessionState,
		error: CursorRunError,
		delayMs: number,
		retries: number,
	): Promise<boolean> {
		if (session.cancelled) {
			return false;
		}
		const title =
			error.failure.kind === "rate_limit"
				? "Cursor rate limit hit"
				: "Cursor connection interrupted";
		const seconds = Math.round(delayMs / 1000);
		const maxRetries = this.promptRetryDelaysMs.length;
		// One notice per turn; a notice for every quick retry would flood the client.
		if (retries === 0) {
			await this.emitNotice(
				session,
				"warning",
				title,
				`Retrying in ${seconds} s, up to ${maxRetries} ${maxRetries === 1 ? "time" : "times"}. Cancel to stop.`,
			);
		}
		this.logger.warn?.(
			`[cursor-acp] ${title}; retry ${retries + 1}/${maxRetries} in ${seconds}s`,
			error.failure.code ?? error.failure.message,
		);

		const wait = new AbortController();
		session.retryWait = wait;
		try {
			await sleep(delayMs, undefined, { signal: wait.signal });
		} catch {
			// Aborted by session/cancel.
		} finally {
			if (session.retryWait === wait) {
				session.retryWait = undefined;
			}
		}
		return !session.cancelled;
	}

	private async reportRunFailure(
		session: SessionState,
		error: CursorRunError,
		toolsRan: boolean,
		retries: number,
	): Promise<RequestError> {
		const { failure } = error;
		if (failure.kind === "auth") {
			this.loggedInUntil = 0;
		}
		const modelName =
			findParameterModelInCatalog(session.modelCatalog, session.modelId)?.name ??
			session.modelId ??
			"auto";
		const { title, description } = describeCursorFailure(failure, {
			modelName,
			toolsRan,
			retries,
		});
		await this.emitNotice(session, "error", title, description);

		const message =
			failure.kind === "unknown"
				? `${title}. ${description}`
				: `${title}. ${description} (Cursor: ${failure.message})`;
		const data = {
			kind: failure.kind,
			...(failure.code ? { code: failure.code } : {}),
			...(failure.requestId ? { requestId: failure.requestId } : {}),
			retries,
			cursorMessage: failure.message,
		};
		return failure.kind === "auth"
			? RequestError.authRequired(data, message)
			: RequestError.internalError(data, message);
	}

	private async stopRunningSubagents(session: SessionState): Promise<void> {
		if (!session.subagents?.hasRunningChildren) {
			return;
		}
		const notifications = session.subagents.stopAll(
			session.cancelled ? { state: "idle", stopReason: "cancelled" } : { state: "unknown" },
		);
		for (const notification of notifications) {
			try {
				await this.client.sessionUpdate(notification);
			} catch (error) {
				this.logger.warn?.("[cursor-acp] Unable to report subagent state", error);
			}
		}
	}

	private async requestPermissionToRetry(
		sessionId: string,
		rejectedToolCall: RejectedToolCall,
	): Promise<"allow_once" | "allow_always" | "reject"> {
		const response = await this.client.requestPermission({
			options: [
				{
					kind: "allow_once",
					name: "Allow once",
					optionId: "allow_once",
				},
				{
					kind: "allow_always",
					name: "Always allow",
					optionId: "allow_always",
				},
				{
					kind: "reject_once",
					name: "Reject",
					optionId: "reject",
				},
			],
			sessionId,
			toolCall: {
				toolCallId: rejectedToolCall.toolCallId,
				rawInput: rejectedToolCall.rawInput,
				title: rejectedToolCall.title,
			},
		});

		if (response.outcome?.outcome !== "selected") {
			return "reject";
		}

		switch (response.outcome.optionId) {
			case "allow_once":
			case "allow_always":
				return response.outcome.optionId;
			case "reject":
			default:
				return "reject";
		}
	}

	private async handleNativeSessionUpdate(
		session: SessionState,
		notification: SessionNotification,
	): Promise<void> {
		appendDebugLog("native.update.raw", notification.update);
		const update = normalizeNativeToolUpdateForClient(
			notification.update,
			this.clientCapabilities,
		);
		appendDebugLog("native.update.normalized", update);

		if (session.activePrompt) {
			appendAssistantTextFromNativeChunk(update, session.activePrompt.assistantTextChunks);
			recordTurnArtifactsFromNativeSessionUpdate(session.activePrompt.turnArtifacts, update);
		}

		if (update.sessionUpdate === "current_mode_update") {
			const translatedMode = this.translateNativeMode(session, update.currentModeId);
			this.setSessionModeState(session, translatedMode);
			await this.persistSessionMeta(session);
			await this.emitOrQueueNotification(session, {
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "current_mode_update",
					currentModeId: translatedMode,
				},
			});
			return;
		}

		if (update.sessionUpdate === "available_commands_update") {
			session.nativeAvailableCommands = update.availableCommands ?? [];
			await this.emitOrQueueNotification(session, {
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "available_commands_update",
					availableCommands: this.availableCommandsForSession(session),
				},
			});
			return;
		}

		await this.emitOrQueueNotification(session, {
			sessionId: session.sessionId,
			update,
		});
	}

	private async emitOrQueueNotification(
		session: SessionState,
		notification: SessionNotification,
	): Promise<void> {
		if (!session.notificationsReady) {
			session.pendingNotifications.push(notification);
			return;
		}

		await this.client.sessionUpdate(notification);
	}

	private async emitNotice(
		session: SessionState,
		severity: Extract<SessionNotification["update"], { sessionUpdate: "notice" }>["severity"],
		title: string,
		description?: string,
	): Promise<void> {
		if (this.clientCapabilities?.session?.notices == null) {
			return;
		}

		try {
			await this.emitOrQueueNotification(session, {
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "notice",
					severity,
					title,
					...(description ? { description } : {}),
				},
			});
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to send notice", title, error);
		}
	}

	private async flushPendingNotifications(session: SessionState): Promise<void> {
		if (
			this.sessions[session.sessionId] !== session ||
			!session.notificationsReady ||
			session.pendingNotifications.length === 0
		) {
			return;
		}

		const notifications = session.pendingNotifications.splice(0);
		for (const notification of notifications) {
			if (this.sessions[session.sessionId] !== session) {
				return;
			}
			await this.client.sessionUpdate(notification);
		}
	}

	private hasNativeSlashCommand(session: SessionState, commandName: string): boolean {
		const normalized = normalizeSlashCommandName(commandName).toLowerCase();
		return session.nativeAvailableCommands.some(
			(command) => normalizeSlashCommandName(command.name).toLowerCase() === normalized,
		);
	}

	private availableCommandsForSession(session: SessionState): AvailableCommand[] {
		return mergeAvailableSlashCommands(
			session.nativeAvailableCommands,
			session.customSlashCommands,
			session.customSkills,
		);
	}

	/**
	 * Native `cursor-agent acp` uses the backend session id in payloads; the outer ACP client
	 * only knows the wrapper session id. Rewrite when the id is missing or matches the backend.
	 */
	private rewriteNativeExtensionParams(
		session: SessionState,
		params: Record<string, unknown>,
	): Record<string, unknown> {
		const sid = params.sessionId;
		const backendId = session.backendSessionId;
		if (
			sid === undefined ||
			(typeof sid === "string" && backendId !== undefined && sid === backendId)
		) {
			return { ...params, sessionId: session.sessionId };
		}

		return { ...params };
	}

	private async handleNativePermissionRequest(
		session: SessionState,
		request: RequestPermissionRequest,
	): Promise<RequestPermissionResponse> {
		if (session.cancelled) {
			return { outcome: { outcome: "cancelled" } };
		}

		if (session.modeId === "yolo") {
			return this.approvePermissionRequest(request);
		}

		return await this.client.requestPermission({
			...request,
			sessionId: session.sessionId,
			toolCall: normalizePermissionToolCallTitle(request.toolCall),
		});
	}

	private approvePermissionRequest(request: RequestPermissionRequest): RequestPermissionResponse {
		const normalizedKinds = request.options.map((option) => ({
			optionId: option.optionId,
			kind: option.kind.replace(/-/g, "_"),
		}));

		const allowAlways = normalizedKinds.find((option) => option.kind === "allow_always");
		if (allowAlways) {
			return {
				outcome: {
					outcome: "selected",
					optionId: allowAlways.optionId,
				},
			};
		}

		const allowOnce = normalizedKinds.find((option) => option.kind === "allow_once");
		if (allowOnce) {
			return {
				outcome: {
					outcome: "selected",
					optionId: allowOnce.optionId,
				},
			};
		}

		const fallback = request.options.find((option) => option.kind.startsWith("allow"));
		if (!fallback) {
			throw RequestError.internalError(
				undefined,
				"Native ACP permission request did not expose an allow option",
			);
		}

		return {
			outcome: {
				outcome: "selected",
				optionId: fallback.optionId,
			},
		};
	}

	private modeToNativeMode(modeId: SessionModeId): NativeModeId {
		switch (modeId) {
			case "default":
			case "auto-review":
			case "yolo":
				return "agent";
			case "ask":
				return "ask";
			case "plan":
				return "plan";
		}
	}

	private translateNativeMode(session: SessionState, nativeModeId: string): SessionModeId {
		switch (nativeModeId) {
			case "agent":
				return session.lastAgentModeId;
			case "ask":
				return "ask";
			case "plan":
				return "plan";
			default:
				return session.modeId;
		}
	}

	private async applySessionMode(session: SessionState, modeId: SessionModeId): Promise<void> {
		const canSetNativeMode =
			session.nativeClient?.alive &&
			!(session.nativeStartPromise && !session.backendSessionId);

		if (canSetNativeMode) {
			const nativeMode = this.modeToNativeMode(modeId);
			await session.nativeClient!.setNativeMode(nativeMode);
			session.appliedNativeModeId = nativeMode;
		}

		this.setSessionModeState(session, modeId);
		await this.persistSessionMeta(session);
	}

	private setSessionModeState(session: SessionState, modeId: SessionModeId): void {
		session.modeId = modeId;
		if (isAgentSessionMode(modeId)) {
			session.lastAgentModeId = modeId;
		}
	}

	private async persistSessionMeta(session: SessionState): Promise<void> {
		await recordSessionMeta(session.cwd, session.sessionId, {
			backendSessionId: session.backendSessionId,
			modeId: session.modeId,
			modelId: session.configuredModelId ?? session.modelId,
			thinkingLevel: session.configuredThinkingLevel ?? session.thinkingLevel,
			fastValue: session.configuredFastValue ?? session.fastValue,
			contextValue: session.configuredContextValue ?? session.contextValue,
			...(session.title !== undefined ? { title: session.title } : {}),
		});
	}

	private requireSession(sessionId: string): SessionState {
		const session = this.sessions[sessionId];
		if (!session) {
			throw RequestError.invalidParams({ sessionId }, `Session not found: ${sessionId}`);
		}

		return session;
	}
}

export function maybeEmitSessionUpdate(
	client: CursorAcpClient,
	notification: SessionNotification,
): Promise<void> {
	return client.sessionUpdate(notification);
}
