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
	PromptRequest,
	PromptResponse,
	ReadTextFileRequest,
	ReadTextFileResponse,
	RequestError,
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
import { AssistantReply, type ReplyText } from "./assistant-reply.js";
import { CursorAuth, type CursorAuthClient, type ParsedAuthStatus } from "./auth.js";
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
import type {
	ChatCost,
	CursorPromptRun,
	CursorRunner,
	CursorStreamEvent,
	RunPromptOptions,
	RunPromptResult,
} from "./cursor-runner.js";
import { CursorSdkRunner, isPendingAgentId } from "./cursor-sdk-runner.js";
import type {
	ExtendedLoadSessionResponse,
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
	handleSlashCommand,
	isBuiltInSlashCommand,
	loadCustomSlashCommands,
	mergeAvailableSlashCommands,
	resolveCustomSlashCommandPrompt,
	resolveSkillSlashCommandPrompt,
} from "./slash-commands.js";
import type { CursorModelDescriptor } from "./model-types.js";
import { CustomSkill, loadCustomSkills, nestedWorkspaceSkillsPrompt } from "./skills.js";
import { adapterVersion } from "./version.js";
import { resolveWorkspaceRoots } from "./workspace-roots.js";
import { SubagentTracker } from "./subagents.js";
import {
	availableModes,
	DEFAULT_MODE_ID,
	getEnvDefaultContext,
	getEnvDefaultMode,
	getEnvDefaultModel,
	getEnvDefaultThinking,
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
	isSafeSessionId,
	listSessions,
	moveSessionFile,
	readSessionMeta,
	recordAssistantMessage,
	recordSessionMeta,
	recordSessionTitle,
	recordUserMessage,
	replaySessionHistory,
	sanitizeSessionTitle,
	sessionFilePath,
	type SessionMeta,
} from "./session-storage.js";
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

/** Waits until the promise settles, but not longer than the timeout. */
async function settleWithin(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const timeout = new Promise<void>((resolve) => {
		timer = setTimeout(resolve, timeoutMs);
	});
	await Promise.race([promise.catch(() => undefined), timeout]);
	clearTimeout(timer);
}

/** True while a turn runs, also between its Cursor runs. */
function isBusy(session: SessionState): boolean {
	return Boolean(session.activeTurn || session.activeRun);
}

/** The running turn, when a message sent now can still join it. */
function steerableTurn(session: SessionState): PromptTurn | undefined {
	const turn = session.activeTurn;
	return turn && !turn.closed && !turn.signal.aborted ? turn : undefined;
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

/** What the events of one Cursor run have shown so far. */
interface RunProgress {
	toolsRan: boolean;
	usage?: Usage;
	rejectedToolCalls: RejectedToolCall[];
	toolUseCache: Record<string, CachedToolUse>;
	streamedShellOutput: Set<string>;
}

interface PromptAttemptResult {
	stopReason: PromptResponse["stopReason"];
	rejectedToolCalls: RejectedToolCall[];
	usage?: Usage;
}

/** The settings that a session keeps when it is saved, resumed, or forked. */
type SessionSettings = Pick<
	SessionMeta,
	"modeId" | "modelId" | "thinkingLevel" | "fastValue" | "contextValue"
>;

/** The settings to save or copy: what the user chose, or else what the model uses. */
function sessionSettings(session: SessionState): SessionSettings {
	return {
		modeId: session.modeId,
		modelId: session.configuredModelId ?? session.modelId,
		thinkingLevel: session.configuredThinkingLevel ?? session.thinkingLevel,
		fastValue: session.configuredFastValue ?? session.fastValue,
		contextValue: session.configuredContextValue ?? session.contextValue,
	};
}

/** The part that the requests to create, load, resume, and fork a session share. */
type SessionRequest = Pick<
	ResumeSessionRequest,
	"cwd" | "additionalDirectories" | "mcpServers" | "configOptions"
>;

/** What a new session state takes over from the request, a saved session, or a fork source. */
interface InitialSessionState {
	settings?: SessionSettings;
	backendSessionId?: string;
	/** Backend chats that the session used before. */
	costChatIds?: string[];
	historyPromptPrefix?: string;
	title?: string;
}

interface SavedSession extends InitialSessionState {
	filePath: string;
	/** Whether the session was saved for another `cwd`, so its metadata must be saved again. */
	moved: boolean;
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
	activeRun?: ActiveRunState;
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
	/** The model picker built from the runner's catalog, for older ACP clients. */
	models?: LegacySessionModels;
	customSlashCommands: CustomSlashCommand[];
	customSkills: CustomSkill[];
	configMutationPromise?: Promise<void>;
	notificationsReady: boolean;
	pendingNotifications: SessionNotification[];
	modelCatalog?: CursorModelDescriptor[];
}

export interface CursorAcpAgentOptions {
	runner?: CursorRunner;
	auth?: CursorAuthClient;
	logger?: Logger;
	/** Backoff before each automatic retry of a failed Cursor run; its length caps the retries. */
	promptRetryDelaysMs?: readonly number[];
	/** Delays after a turn at which the session cost is read. */
	costRefreshDelaysMs?: readonly number[];
}

export class CursorAcpAgent {
	/** Without a prototype, because clients choose the keys. */
	private readonly sessions = Object.create(null) as Record<string, SessionState>;
	private clientCapabilities?: ClientCapabilities;
	private defaultModeId?: SessionModeId;
	private defaultModelId?: string;
	private defaultThinkingLevel?: string;
	private defaultFastValue?: string;
	private defaultContextValue?: string;

	private readonly runner: CursorRunner;
	private readonly auth: CursorAuthClient;
	private readonly logger: Logger;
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
		this.promptRetryDelaysMs = options.promptRetryDelaysMs ?? DEFAULT_PROMPT_RETRY_DELAYS_MS;
		this.costRefreshDelaysMs = options.costRefreshDelaysMs ?? DEFAULT_COST_REFRESH_DELAYS_MS;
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
		const { session, response } = await this.createSession(
			sessionId,
			{ ...params, cwd: path.resolve(params.cwd) },
			{
				settings: {
					modeId: this.extractRequestedInitialMode(params),
					modelId: this.extractRequestedInitialModel(params),
					thinkingLevel: this.extractRequestedInitialThinking(params),
					fastValue: this.extractRequestedInitialFast(params),
					contextValue: this.extractRequestedInitialContext(params),
				},
			},
		);
		return await this.withDeferredSessionNotifications(session, async () => ({
			sessionId,
			...response,
		}));
	}

	/**
	 * Copies the source session's Cursor agent and visible history to a new session. When the
	 * agent cannot be copied, the next prompt carries the visible history instead. A JetBrains
	 * Air fork point ends the copied history at that assistant message.
	 */
	async unstable_forkSession(params: ForkSessionRequest): Promise<ForkSessionResponse> {
		if (params.cursorId != null) {
			throw RequestError.invalidParams({ cursorId: params.cursorId }, "Unknown fork cursor");
		}
		this.validateInitialConfigOptions(params.configOptions);
		const cwd = path.resolve(params.cwd);
		const source = this.sessions[params.sessionId];
		const sourceFilePath = await findSessionFile(params.sessionId, source?.cwd ?? cwd);
		if (!source && !sourceFilePath) {
			throw RequestError.invalidParams(undefined, `Session not found: ${params.sessionId}`);
		}
		const meta = sourceFilePath ? await readSessionMeta(sourceFilePath) : {};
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
						sessionId: params.sessionId,
						sourceCwd: source?.cwd ?? meta.cwd ?? cwd,
						backendSessionId: source ? source.backendSessionId : meta.backendSessionId,
						cwd,
					});
		let historyPromptPrefix: string | undefined;
		if (sourceFilePath) {
			await copySessionHistory({
				sourceFilePath,
				sourceSessionId: params.sessionId,
				cwd,
				sessionId,
				messageCount: forkPoint?.messageCount,
			});
			if (!backendSessionId) {
				historyPromptPrefix = await buildHistoryPromptPrefix(
					sessionFilePath(cwd, sessionId),
					sessionId,
				);
			}
		}

		const { session, response } = await this.createSession(
			sessionId,
			{ ...params, cwd, mcpServers: params.mcpServers ?? source?.mcpServers },
			{
				settings: source ? sessionSettings(source) : meta,
				backendSessionId,
				historyPromptPrefix,
			},
		);
		// Like `session/resume`, a fork does not replay the history: the client has it.
		return await this.withDeferredSessionNotifications(session, async () => {
			await this.persistSessionMeta(session);
			await this.noticeMissingContext(session);
			return { sessionId, ...response };
		});
	}

	/** Returns the ID of the copied Cursor agent, or `undefined` when it was not copied. */
	private async forkBackendSession(options: {
		sessionId: string;
		sourceCwd: string;
		backendSessionId: string | undefined;
		cwd: string;
	}): Promise<string | undefined> {
		if (!options.backendSessionId || !this.runner.forkChat) {
			return undefined;
		}
		try {
			return await this.runner.forkChat({
				backendSessionId: options.backendSessionId,
				sourceWorkspace: options.sourceCwd,
				workspace: options.cwd,
			});
		} catch (error) {
			this.logger.error(
				`[cursor-acp] Unable to copy the Cursor agent of session ${options.sessionId}`,
				error,
			);
			return undefined;
		}
	}

	private async noticeMissingContext(session: SessionState): Promise<void> {
		if (session.historyPromptPrefix) {
			await this.emitNotice(
				session,
				"warning",
				"Cursor context not copied",
				"The adapter sends the visible history with the next prompt. Tool results and file contents from the earlier turns can be missing.",
			);
		}
	}

	/** Unlike `session/load`, `session/resume` does not replay the history. */
	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		return await this.openSavedSession(params, { replay: false });
	}

	/** Without a saved session, a new and empty session gets the requested ID. */
	private async openSavedSession(
		params: ResumeSessionRequest,
		{ replay }: { replay: boolean },
	): Promise<ExtendedResumeSessionResponse> {
		const { sessionId } = params;
		if (!isSafeSessionId(sessionId)) {
			throw RequestError.invalidParams({ sessionId }, `Invalid session ID: ${sessionId}`);
		}
		this.validateInitialConfigOptions(params.configOptions);
		const cwd = path.resolve(params.cwd);
		// First, because a running turn still writes to the file.
		await this.closeSession({ sessionId });
		const saved = await this.readSavedSession(sessionId, cwd);
		const { session, response } = await this.createSession(
			sessionId,
			{ ...params, cwd },
			saved,
		);
		this.scheduleCostRefresh(session, [0]);

		return await this.withDeferredSessionNotifications(session, async () => {
			if (!saved) {
				this.logger.error(
					`[cursor-acp] Session file not found for sessionId: ${sessionId}, creating new session`,
				);
				await this.emitNotice(
					session,
					"warning",
					"Saved session not found",
					"The adapter started a new, empty session with the same ID.",
				);
				return response;
			}
			if (saved.moved) {
				if (session.backendSessionId) {
					await this.persistSessionMeta(session);
				} else {
					// The saved agent was not copied; its ID must not be used in this workspace.
					await this.ensureLegacyBackendSessionId(session);
				}
			}
			if (replay) {
				await this.replayStoredSessionHistory(session, saved.filePath);
			}
			await this.noticeMissingContext(session);
			return response;
		});
	}

	/**
	 * Reads a saved session. Its file and its Cursor agent belong to one workspace, so for
	 * another `cwd` the file is moved and the agent is copied.
	 */
	private async readSavedSession(
		sessionId: string,
		cwd: string,
	): Promise<SavedSession | undefined> {
		const storedPath = await findSessionFile(sessionId, cwd);
		if (!storedPath) {
			return undefined;
		}
		const meta = await readSessionMeta(storedPath);
		let filePath = storedPath;
		try {
			filePath = await moveSessionFile(storedPath, cwd, sessionId);
		} catch (error) {
			this.logger.warn?.(`[cursor-acp] Unable to move session ${sessionId} to ${cwd}`, error);
		}

		const sourceCwd = meta.cwd ?? cwd;
		const backendSessionId =
			sourceCwd === cwd
				? meta.backendSessionId
				: await this.forkBackendSession({
						sessionId,
						sourceCwd,
						backendSessionId: meta.backendSessionId,
						cwd,
					});
		return {
			filePath,
			moved: filePath !== storedPath || sourceCwd !== cwd,
			settings: meta,
			backendSessionId,
			costChatIds: meta.backendSessionIds,
			// Without a saved agent, the next prompt carries the visible history.
			historyPromptPrefix:
				!backendSessionId || isPendingAgentId(backendSessionId)
					? await buildHistoryPromptPrefix(filePath, sessionId)
					: undefined,
			title: meta.title,
		};
	}

	/** Compatibility alias for callers that still use the pre-1.9 `unstable_` name. */
	async unstable_resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		return await this.resumeSession(params);
	}

	async unstable_listSessions(params: ListSessionsRequest): Promise<ListSessionsResponse> {
		const PAGE_SIZE = 50;
		const sessions = await listSessions(params.cwd ? path.resolve(params.cwd) : undefined);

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

	/**
	 * The history goes out before the response, as `session/load` requires. Commands and
	 * notices follow the response, so they do not interleave with the history.
	 */
	async loadSession(params: ResumeSessionRequest): Promise<ExtendedLoadSessionResponse> {
		return await this.openSavedSession(params, { replay: true });
	}

	async authenticate(params: AuthenticateRequest): Promise<void> {
		if (params.methodId !== "cursor_login" && params.methodId !== "cursor-login") {
			throw RequestError.invalidParams(
				{ methodId: params.methodId },
				`Unsupported auth method: ${params.methodId}`,
			);
		}

		this.loggedInUntil = 0;
		const current = await this.auth.status();
		if (current.loggedIn) {
			return;
		}
		const status = await this.auth.ensureLoggedIn();
		if (!status.loggedIn) {
			throw RequestError.authRequired();
		}
		this.credentialsChanged();
	}

	/** Clears what still depends on the earlier login. */
	private credentialsChanged(): void {
		this.loggedInUntil = 0;
		this.runner.credentialsChanged?.();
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
		this.credentialsChanged();
		return {};
	}

	async deleteSession(params: DeleteSessionRequest): Promise<DeleteSessionResponse> {
		const active = this.sessions[params.sessionId];
		if (active) {
			active.deleted = true;
			await this.closeSession({ sessionId: params.sessionId });
		}
		const filePath = await findSessionFile(params.sessionId, active?.cwd ?? process.cwd());
		if (!active && !filePath) {
			throw RequestError.sessionNotFound(params.sessionId);
		}
		const meta = filePath ? await readSessionMeta(filePath) : {};
		const backendSessionId = active?.backendSessionId ?? meta.backendSessionId;
		const sessionCwd = active?.cwd ?? meta.cwd ?? process.cwd();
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
			cancelGeneration: 0,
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
		let status: ParsedAuthStatus;
		try {
			status = await this.auth.status();
		} catch (error) {
			// An outage says nothing about the login. If it lasts, the run reports it.
			this.logger.warn?.("[cursor-acp] Unable to check the login", error);
			return;
		}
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
			this.steerTurn(session, turn, steered);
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
			this.steerTurn(session, turn, steered);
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
		if (!slash.hasSlash) {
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
	private steerTurn(session: SessionState, turn: PromptTurn, message: UserMessage): void {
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

		this.queueHistory(turn, async () => {
			await this.recordReplyPart(session, replyPart);
			await this.recordUserText(session, message);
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
		await settleWithin(
			Promise.all(pending.map(async (entry) => await entry.settled)),
			STEER_SETTLE_TIMEOUT_MS,
		);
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
		let startHistory!: () => void;
		const historyStarted = new Promise<void>((resolve) => {
			startHistory = resolve;
		});
		const cancellation = new AbortController();
		const turn: PromptTurn = {
			reply: new AssistantReply(),
			steered: [],
			closed: false,
			signal: cancellation.signal,
			cancel: () => cancellation.abort(),
			toolsRan: false,
			historyWrites: historyStarted,
			startHistory,
			done,
		};
		session.activeTurn = turn;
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
			// Updates from before the turn must not arrive in the middle of it.
			await this.flushPendingNotifications(session);
			const cursorMessage = await this.runSlashCommand(session, turn, message);
			let stopReason: PromptResponse["stopReason"] = "end_turn";
			let usage: Usage | undefined;
			if (cursorMessage) {
				await this.requireLogin();
				await this.recordUserText(session, message);
				turn.startHistory();
				({ stopReason, usage } = await this.runWithApproval(session, turn, cursorMessage));
			}
			for (
				let followUp = this.takeFollowUp(turn);
				followUp && !turn.signal.aborted && stopReason !== "cancelled";
				followUp = this.takeFollowUp(turn)
			) {
				await this.requireLogin();
				const result = await this.runWithApproval(session, turn, followUp);
				stopReason = result.stopReason;
				usage = addAcpUsage(usage, result.usage);
			}
			return promptResponse(turn.signal.aborted ? "cancelled" : stopReason, usage);
		} catch (error) {
			turn.closed = true;
			if (turn.signal.aborted) {
				this.logger.warn?.("[cursor-acp] A cancelled turn failed", error);
				return promptResponse("cancelled", undefined);
			}
			if (turn.steered.some((entry) => entry.state === "run")) {
				await this.emitNotice(
					session,
					"warning",
					"Added message not sent",
					"The turn failed before Cursor received the message that you added. Send it again.",
				);
			}
			throw error;
		} finally {
			// Before the first wait: after the last follow-up check, nothing can join the turn.
			turn.closed = true;
			this.queueHistory(turn, async () => {
				await this.recordReplyPart(session, turn.reply.take());
			});
			turn.startHistory();
			await turn.historyWrites;
		}
	}

	/** Saves a later part of the turn. The turn goes on when that fails. */
	private queueHistory(turn: PromptTurn, write: () => Promise<void>): void {
		turn.historyWrites = turn.historyWrites.then(write).catch((error: unknown) => {
			this.logger.error("[cursor-acp] Unable to save the session history", error);
		});
	}

	private async recordUserText(session: SessionState, message: UserMessage): Promise<void> {
		if (!session.deleted) {
			await recordUserMessage(session.cwd, session.sessionId, message.historyText);
		}
	}

	private async recordReplyPart(
		session: SessionState,
		part: ReplyText | undefined,
	): Promise<void> {
		if (part?.text && !session.deleted) {
			await recordAssistantMessage(
				session.cwd,
				session.sessionId,
				part.text,
				part.messageIds,
			);
		}
	}

	/**
	 * Runs an adapter command such as `/model` and answers it. Returns the message to send
	 * to Cursor instead, with a custom command or skill expanded, or `undefined` when the
	 * adapter answered.
	 */
	private async runSlashCommand(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
	): Promise<UserMessage | undefined> {
		const slash = parseLeadingSlashCommand(message.text);
		if (!slash.hasSlash) {
			return message;
		}

		const handled = await handleSlashCommand(slash.command, slash.args, {
			session,
			auth: this.auth,
			signal: turn.signal,
			listModels: async () => await this.runner.listModels(),
			availableCommands: this.availableCommandsForSession(session),
			onModeChanged: async (modeId) => {
				await this.applySessionMode(session, modeId);
				await this.emitModeUpdate(session);
			},
			onModelChanged: async (modelId) => {
				session.modelId = modelId;
				session.configuredModelId = modelId;
				this.syncModelParameters(session);
				await this.persistSessionMeta(session);
				await this.emitConfigOptions(session);
				await this.emitUsageUpdate(session);
			},
			onLoginChanged: () => this.credentialsChanged(),
			onSummarize: this.runner.summarizeChat
				? async () => await this.summarizeSession(session, turn)
				: undefined,
		});
		if (!handled.handled) {
			return this.withExpandedSlashCommand(session, message);
		}

		await this.recordUserText(session, message);
		turn.startHistory();
		if (handled.responseText && !turn.signal.aborted) {
			await this.client.sessionUpdate({
				sessionId: session.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: { type: "text", text: handled.responseText },
					messageId: turn.reply.text(handled.responseText),
				},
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
		const first = await this.runPromptAttemptWithRetries(session, turn, message, false);
		if (first.stopReason === "cancelled" || turn.signal.aborted) {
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
		if (turn.signal.aborted) {
			return { stopReason: "cancelled", usage: first.usage };
		}
		if (approved === "reject") {
			return first;
		}
		if (approved === "allow_always") {
			await this.applySessionMode(session, "yolo");
			await this.emitModeUpdate(session);
		}

		const retry = await this.runPromptAttemptWithRetries(session, turn, message, true);
		return { stopReason: retry.stopReason, usage: addAcpUsage(first.usage, retry.usage) };
	}

	async cancel(params: CancelNotification): Promise<void> {
		const session = this.sessions[params.sessionId];
		if (session) {
			this.cancelSession(session);
		}
	}

	private cancelSession(session: SessionState): void {
		session.cancelGeneration += 1;
		session.activeTurn?.cancel();
		session.activeRun?.cancel();
	}

	/** Cancels the turn of a session and waits a short time for it to end. */
	private async stopSession(session: SessionState): Promise<void> {
		const turn = session.activeTurn;
		if (!turn) {
			return;
		}
		this.cancelSession(session);
		await settleWithin(turn.done, SHUTDOWN_TIMEOUT_MS);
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
		if (params.configId === "mode") {
			await this.emitModeUpdate(session);
		} else {
			await this.emitConfigOptions(session);
		}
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
		session.costRefresh = previous.then(async () => {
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
	}

	private async refreshSessionCost(session: SessionState): Promise<void> {
		for (const chatId of session.costChatIds) {
			// Only the current chat gets new usage; retry earlier chats if cost had not landed yet.
			if (chatId !== session.backendSessionId && session.chatCosts.has(chatId)) {
				continue;
			}
			try {
				const cost = await this.runner.getChatCost!(chatId);
				if (cost) {
					session.chatCosts.set(chatId, cost);
				}
			} catch (error) {
				this.logger.warn?.(`[cursor-acp] Unable to read the cost of ${chatId}`, error);
			}
		}

		let total: ChatCost | undefined;
		for (const cost of session.chatCosts.values()) {
			total = {
				chargedCents: (total?.chargedCents ?? 0) + cost.chargedCents,
				rawCostCents: (total?.rawCostCents ?? 0) + cost.rawCostCents,
			};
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
		await this.emitModeUpdate(session);
		return {};
	}

	async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
		return await this.client.readTextFile(params);
	}

	async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
		return await this.client.writeTextFile(params);
	}

	/**
	 * Its notifications stay queued until `withDeferredSessionNotifications`, because the
	 * client does not know a new session before the response.
	 */
	private async createSession(
		sessionId: string,
		request: SessionRequest,
		initial: InitialSessionState = {},
	): Promise<{ session: SessionState; response: ExtendedResumeSessionResponse }> {
		const { cwd, additionalDirectories, mcpServers, configOptions } = request;
		const { settings, backendSessionId } = initial;
		const configuredModelId = settings?.modelId ?? this.defaultModelId;
		const session: SessionState = {
			sessionId,
			cwd,
			workspaceRoots: await this.resolveSessionWorkspaceRoots(cwd, additionalDirectories),
			mcpServers,
			modeId: settings?.modeId ?? this.defaultModeId ?? DEFAULT_MODE_ID,
			modelId: configuredModelId,
			configuredModelId,
			configuredThinkingLevel: settings?.thinkingLevel ?? this.defaultThinkingLevel,
			configuredFastValue: settings?.fastValue ?? this.defaultFastValue,
			configuredContextValue: settings?.contextValue ?? this.defaultContextValue,
			cancelGeneration: 0,
			customSlashCommands: [],
			customSkills: [],
			notificationsReady: false,
			pendingNotifications: [],
			backendSessionId,
			historyPromptPrefix: initial.historyPromptPrefix,
			costChatIds: new Set([
				...(initial.costChatIds ?? []),
				...(backendSessionId ? [backendSessionId] : []),
			]),
			chatCosts: new Map(),
			title: initial.title,
		};

		this.sessions[sessionId] = session;

		await this.loadSessionSlashExtensions(session);
		const models = await this.getAvailableModels(session);
		session.models = models;
		if (configOptions?.length) {
			await this.applyInitialConfigOptions(session, configOptions);
			if (session.modelId) {
				models.currentModelId = session.modelId;
			}
		}
		await this.emitOrQueueNotification(session, {
			sessionId,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: this.availableCommandsForSession(session),
			},
		});

		return {
			session,
			response: {
				models,
				modes: availableModes(session.modeId),
				configOptions: this.buildConfigOptions(session, models),
			},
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

	/** Runs the last step of a session request; queued notifications follow its response. */
	private async withDeferredSessionNotifications<T>(
		session: SessionState,
		work: () => Promise<T>,
	): Promise<T> {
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
		models: LegacySessionModels | undefined = session.models,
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

	private async summarizeSession(session: SessionState, turn: PromptTurn): Promise<string> {
		if (!this.runner.summarizeChat) {
			return "Conversation summarization is not available in this session.";
		}
		if (!session.backendSessionId) {
			return "Nothing to summarize yet. Send a message first.";
		}
		await this.requireLogin();
		const modeSettings = this.modeToRunnerOptions(session, false);
		try {
			turn.signal.throwIfAborted();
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
				signal: turn.signal,
				onEvent: async (event) => {
					await this.handleSummaryEvent(session, event);
				},
			});
			session.contextTokensUsed = undefined;
			if (result.fallback) {
				// Then `summary` is the trimmed transcript.
				return "Conversation trimmed to free context.";
			}
			const summary = result.summary?.trim();
			return summary
				? `Conversation summarized.\n\n${summary}`
				: "Conversation summarized to free context.";
		} catch (error) {
			return `Unable to summarize conversation: ${errorMessage(error)}`;
		} finally {
			await this.finishUnclosedCompaction(session, turn);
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
		const progress: RunProgress = {
			toolsRan: false,
			rejectedToolCalls: [],
			toolUseCache: {},
			streamedShellOutput: new Set(),
		};
		const result = (stopReason: PromptResponse["stopReason"]): PromptAttemptResult => ({
			stopReason,
			rejectedToolCalls: progress.rejectedToolCalls,
			usage: progress.usage,
		});
		const modeSettings = this.modeToRunnerOptions(session, forceRetry);

		await this.ensureLegacyBackendSessionId(session);
		// No wait after this check: from `activeRun` on, a cancellation stops the run itself.
		if (turn.signal.aborted) {
			return result("cancelled");
		}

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
			onEvent: async (event) => await this.handleRunEvent(session, turn, progress, event),
		});

		session.activeRun = run;

		let completed: RunPromptResult;
		try {
			completed = await run.completed;
		} catch (error) {
			await this.endRun(session, turn);
			if (turn.signal.aborted) {
				return result("cancelled");
			}
			throw new CursorRunError(failureFromThrown(error), progress.toolsRan, progress.usage);
		}
		await this.endRun(session, turn);
		if (turn.signal.aborted) {
			return result("cancelled");
		}

		const resultEvent = completed.resultEvent;
		if (!resultEvent) {
			throw RequestError.internalError(undefined, "Cursor did not emit a result event");
		}

		const subtype = typeof resultEvent.subtype === "string" ? resultEvent.subtype : "";
		const isError = resultEvent.is_error === true;
		if (subtype === "success" && !isError) {
			session.historyPromptPrefix = undefined;
			return result("end_turn");
		}

		const failure = failureFromResultEvent(resultEvent);
		// A rejected tool call can end the run with an error that says nothing more.
		if (isError && progress.rejectedToolCalls.length > 0 && failure.kind === "unknown") {
			return result("end_turn");
		}
		if (
			subtype.includes("max_turn") ||
			subtype.includes("max_budget") ||
			subtype.includes("max_structured")
		) {
			return result("max_turn_requests");
		}

		throw new CursorRunError(failure, progress.toolsRan, progress.usage);
	}

	private async handleRunEvent(
		session: SessionState,
		turn: PromptTurn,
		progress: RunProgress,
		event: CursorStreamEvent,
	): Promise<void> {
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
		if (event.type === "warning") {
			await this.emitNotice(session, "warning", "Cursor warning", String(event.text));
			return;
		}

		// Any model output means the model received the history; a retry must not resend it.
		if (event.type !== "system" && event.type !== "result") {
			session.historyPromptPrefix = undefined;
		}
		if (event.type === "tool_call" && event.subtype !== "updated") {
			progress.toolsRan = true;
			turn.toolsRan = true;
			turn.reply.endStep();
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
			progress.usage = addAcpUsage(progress.usage, toAcpUsage(turnUsage.usage));
			session.contextTokensUsed = estimateContextTokens(turnUsage, session.contextTokensUsed);
			await this.emitUsageUpdate(session);
			return;
		}

		const supportsSubagents = this.clientCapabilities?.subagents != null;
		const mapped = mapCursorEventToAcp(event, {
			sessionId: session.sessionId,
			toolUseCache: progress.toolUseCache,
			logger: this.logger,
			terminalOutput: terminalOutputMode(this.clientCapabilities?._meta),
			streamedShellOutput: progress.streamedShellOutput,
			supportsPlanUpdate: this.clientCapabilities?.plan != null,
			supportsSubagents,
		});

		if (mapped.backendSessionId) {
			session.costChatIds.add(mapped.backendSessionId);
			if (mapped.backendSessionId !== session.backendSessionId) {
				session.backendSessionId = mapped.backendSessionId;
				await this.persistSessionMeta(session);
			}
		}

		if (mapped.rejectedToolCall) {
			progress.rejectedToolCalls.push(mapped.rejectedToolCall);
		}

		for (const notification of mapped.notifications) {
			await this.client.sessionUpdate(withReplyMessageId(notification, turn.reply));
		}

		if (supportsSubagents) {
			session.subagents ??= new SubagentTracker(session.sessionId);
			for (const notification of session.subagents.handleEvent(event)) {
				await this.client.sessionUpdate(notification);
			}
		}
	}

	/** Clears the run of the session, after it has ended, and settles what depended on it. */
	private async endRun(session: SessionState, turn: PromptTurn): Promise<void> {
		session.activeRun = undefined;
		await this.finishUnclosedCompaction(session, turn);
		await this.stopRunningSubagents(session, turn);
		await this.settlePendingSteers(turn);
	}

	private async finishUnclosedCompaction(session: SessionState, turn: PromptTurn): Promise<void> {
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
					status: turn.signal.aborted ? "cancelled" : "failed",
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
		let usage: Usage | undefined;
		for (let retries = 0; ; retries++) {
			const attemptPrompt = toolsRan ? continuationPrompt(message.text) : message.text;
			try {
				const result = await this.runPromptAttempt(
					session,
					turn,
					attemptPrompt,
					message.images,
					forceRetry,
				);
				return { ...result, usage: addAcpUsage(usage, result.usage) };
			} catch (error) {
				if (!(error instanceof CursorRunError)) {
					throw error;
				}
				toolsRan ||= error.toolsRan;
				usage = addAcpUsage(usage, error.usage);
				const delayMs = this.promptRetryDelaysMs[retries];
				if (!error.failure.retryable || delayMs === undefined) {
					throw await this.reportRunFailure(session, error, turn.toolsRan, retries);
				}
				if (!(await this.waitBeforeRetry(session, turn, error, delayMs, retries))) {
					return { stopReason: "cancelled", rejectedToolCalls: [], usage };
				}
			}
		}
	}

	/** Resolves `false` when `session/cancel` interrupts the wait. */
	private async waitBeforeRetry(
		session: SessionState,
		turn: PromptTurn,
		error: CursorRunError,
		delayMs: number,
		retries: number,
	): Promise<boolean> {
		if (turn.signal.aborted) {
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

		try {
			await sleep(delayMs, undefined, { signal: turn.signal });
		} catch {
			// Aborted by session/cancel.
		}
		return !turn.signal.aborted;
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

	private async stopRunningSubagents(session: SessionState, turn: PromptTurn): Promise<void> {
		if (!session.subagents?.hasRunningChildren) {
			return;
		}
		const notifications = session.subagents.stopAll(
			turn.signal.aborted ? { state: "idle", stopReason: "cancelled" } : { state: "unknown" },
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

	private async emitOrQueueNotification(
		session: SessionState,
		notification: SessionNotification,
	): Promise<void> {
		session.pendingNotifications.push(notification);
		await this.flushPendingNotifications(session);
	}

	private async emitConfigOptions(session: SessionState): Promise<void> {
		await this.emitOrQueueNotification(session, {
			sessionId: session.sessionId,
			update: {
				sessionUpdate: "config_option_update",
				configOptions: this.buildConfigOptions(session),
			},
		});
	}

	/** Clients show the mode from the session modes or from the config options. */
	private async emitModeUpdate(session: SessionState): Promise<void> {
		await this.emitOrQueueNotification(session, {
			sessionId: session.sessionId,
			update: { sessionUpdate: "current_mode_update", currentModeId: session.modeId },
		});
		await this.emitConfigOptions(session);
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

	/** Starts to send the whole queue at once, so a later update cannot overtake a part of it. */
	private async flushPendingNotifications(session: SessionState): Promise<void> {
		if (this.sessions[session.sessionId] !== session || !session.notificationsReady) {
			return;
		}
		await Promise.all(
			session.pendingNotifications
				.splice(0)
				.map(async (notification) => await this.client.sessionUpdate(notification)),
		);
	}

	private availableCommandsForSession(session: SessionState): AvailableCommand[] {
		return mergeAvailableSlashCommands(session.customSlashCommands, session.customSkills);
	}

	private async applySessionMode(session: SessionState, modeId: SessionModeId): Promise<void> {
		session.modeId = modeId;
		await this.persistSessionMeta(session);
	}

	private async persistSessionMeta(session: SessionState): Promise<void> {
		if (session.deleted) {
			return;
		}
		await recordSessionMeta(session.cwd, session.sessionId, {
			backendSessionId: session.backendSessionId,
			...sessionSettings(session),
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
