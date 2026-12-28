import {
	AuthenticateRequest,
	AuthStatusRequest,
	AuthStatusResponse,
	AvailableCommand,
	CancelNotification,
	CloseSessionRequest,
	CloseSessionResponse,
	DeleteSessionRequest,
	DeleteSessionResponse,
	ForkSessionRequest,
	ForkSessionResponse,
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
	RequestPermissionRequest,
	RequestPermissionResponse,
	ResumeSessionRequest,
	ResumeSessionResponse,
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
	WriteTextFileRequest,
	WriteTextFileResponse,
} from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { isDeepStrictEqual } from "node:util";
import packageJson from "../package.json" with { type: "json" };
import { CursorAuth, type CursorAuthClient, type ParsedAuthStatus } from "./auth.js";
import { finishUnclosedCompaction, reportCompactionEvent } from "./compaction.js";
import { measuredUsageFromEvent } from "./context-usage.js";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import type { RejectedToolCall } from "./cursor-event-mapper.js";
import type { CursorRunner } from "./cursor-runner.js";
import { CursorSdkRunner, isPendingAgentId } from "./cursor-sdk-runner.js";
import type {
	ExtendedLoadSessionResponse,
	ExtendedNewSessionResponse,
	ExtendedResumeSessionResponse,
	LegacySetSessionModelRequest,
	LegacySetSessionModelResponse,
} from "./legacy-session-models.js";
import { MessageRunner } from "./message-runner.js";
import { hasListedModels } from "./model-id.js";
import type { CursorModelDescriptor } from "./model-types.js";
import { parseLeadingSlashCommand } from "./prompt-conversion.js";
import {
	cancelTurn,
	createPromptTurn,
	expandSlashCommand,
	queueHistory,
	recordReplyPart,
	recordUserText,
	steerableTurn,
	steerRunningTurn,
	stopTurn,
	takeFollowUp,
	toUserMessage,
} from "./prompt-turn.js";
import {
	applyConfigOption,
	applyInitialConfigOptions,
	applySessionMode,
	buildConfigOptions,
	legacySessionModels,
	selectModel,
	updateSessionModels,
	validateInitialConfigOptions,
	withConfigMutation,
} from "./session-config-options.js";
import { SessionCostReader } from "./session-cost.js";
import {
	extractSessionDefaults,
	type SessionSettings,
	withDefaultSettings,
} from "./session-defaults.js";
import { SessionNotifier } from "./session-notifier.js";
import {
	createSessionState,
	isBusy,
	modeToRunnerOptions,
	persistSessionMeta,
	type PromptTurn,
	reusableAgentId,
	runnerSessionOptions,
	sessionSettings,
	type SessionState,
	type UserMessage,
} from "./session-state.js";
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
	recordSessionTitle,
	replaySessionHistory,
	sanitizeSessionTitle,
	sessionFilePath,
} from "./session-storage.js";
import {
	availableModes,
	getEnvDefaultContext,
	getEnvDefaultMode,
	getEnvDefaultModel,
	getEnvDefaultThinking,
	isSteeringEnabled,
	normalizeModeId,
} from "./settings.js";
import { loadCustomSkills } from "./skills.js";
import {
	handleSlashCommand,
	loadCustomSlashCommands,
	mergeAvailableSlashCommands,
} from "./slash-commands.js";
import { errorMessage, isObject, KeyedQueue, Logger, waitWithin } from "./utils.js";
import { adapterVersion } from "./version.js";
import { resolveWorkspaceRoots } from "./workspace-roots.js";

/** Delay before each automatic retry of a rate-limited or interrupted Cursor run. */
const DEFAULT_PROMPT_RETRY_DELAYS_MS = Array.from({ length: 30 }, () => 1_000);
/** Cursor reports cost some seconds after a turn ends, so the cost is read again later. */
const DEFAULT_COST_REFRESH_DELAYS_MS = [0, 10_000, 30_000];
/** How long a successful login check is kept, so a prompt does not wait for it each time. */
const LOGIN_CHECK_TTL_MS = 5 * 60_000;
/** How long a request waits for the model list before it goes on with the known models. */
const MODEL_LIST_TIMEOUT_MS = 5_000;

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

/** `_meta.steering.idleBehavior` of a steering request. */
function steeringIdleBehavior(meta: unknown): string | undefined {
	const steering = isObject(meta) && isObject(meta.steering) ? meta.steering : undefined;
	return typeof steering?.idleBehavior === "string" ? steering.idleBehavior : undefined;
}

/** The part that the requests to create, load, resume, and fork a session share. */
type SessionRequest = Pick<
	ResumeSessionRequest,
	"cwd" | "additionalDirectories" | "mcpServers" | "configOptions"
>;

/** What a new session state takes over from the request, a saved session, or a fork source. */
interface InitialSessionState {
	settings?: SessionSettings;
	requestedSettings?: SessionSettings;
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

/** A closed session whose turn can still save its reply. */
interface ClosingSession {
	session: SessionState;
	/** Settles when `session/close` can answer, which can be before the turn has ended. */
	stopped: Promise<void>;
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
	/** Closed sessions, until their turn has ended. */
	private readonly closing = new Set<ClosingSession>();
	/** Requests to open the same saved session run one after the other. */
	private readonly opening = new KeyedQueue();
	/** From `initialize`, or else from the environment. */
	private defaults: SessionSettings = {};

	private readonly runner: CursorRunner;
	private readonly auth: CursorAuthClient;
	private readonly logger: Logger;
	private readonly notifier: SessionNotifier;
	private readonly costs: SessionCostReader;
	private readonly messages: MessageRunner;
	private readonly costRefreshDelaysMs: readonly number[];
	/** Time until which the last successful login check is valid. */
	private loggedInUntil = 0;
	/** Set when a run could not sign in: the login that is stored here is not proof then. */
	private signInFailed = false;
	/** The status that the client got last. */
	private sentAuthStatus?: AuthStatusResponse;
	/** Incremented by each report of the status, so that an older one does not go out late. */
	private authStatusReports = 0;

	constructor(
		private readonly client: CursorAcpClient,
		options: CursorAcpAgentOptions = {},
	) {
		this.logger = options.logger ?? console;
		this.runner = options.runner ?? new CursorSdkRunner(undefined, this.logger);
		this.auth = options.auth ?? new CursorAuth();
		const isOpen = (session: SessionState) => this.isOpen(session);
		this.notifier = new SessionNotifier(client, isOpen, this.logger);
		this.costs = new SessionCostReader(this.runner, this.notifier, isOpen, this.logger);
		this.messages = new MessageRunner(
			this.runner,
			client,
			this.notifier,
			this.logger,
			options.promptRetryDelaysMs ?? DEFAULT_PROMPT_RETRY_DELAYS_MS,
			() => {
				this.loggedInUntil = 0;
				this.signInFailed = true;
				void this.reportAuthStatus();
			},
		);
		this.costRefreshDelaysMs = options.costRefreshDelaysMs ?? DEFAULT_COST_REFRESH_DELAYS_MS;
	}

	async initialize(request: InitializeRequest): Promise<InitializeResponse> {
		this.notifier.clientCapabilities = request.clientCapabilities;
		appendDebugLog("initialize.clientCapabilities", request.clientCapabilities ?? null);

		const requested = extractSessionDefaults(request, request.clientCapabilities?._meta);
		this.defaults = {
			modeId: requested.modeId ?? getEnvDefaultMode(),
			modelId: requested.modelId ?? getEnvDefaultModel(),
			thinkingLevel: requested.thinkingLevel ?? getEnvDefaultThinking(),
			fastValue: requested.fastValue,
			contextValue: requested.contextValue ?? getEnvDefaultContext(),
		};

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
		validateInitialConfigOptions(params.configOptions);
		const sessionId = randomUUID();
		const requestedSettings = extractSessionDefaults(params);
		const { session, response } = await this.createSession(
			sessionId,
			{ ...params, cwd: path.resolve(params.cwd) },
			{ settings: requestedSettings, requestedSettings },
		);
		return await this.notifier.deferUntilResponse(session, async () => ({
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
		validateInitialConfigOptions(params.configOptions);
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
						backendSessionId: source ? reusableAgentId(source) : meta.backendSessionId,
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
		return await this.notifier.deferUntilResponse(session, async () => {
			await persistSessionMeta(session);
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
			await this.notifier.sendNotice(
				session,
				"warning",
				"Cursor context not copied",
				"The adapter sends the visible history with the next prompt. Tool results and file contents from the earlier turns can be missing.",
			);
		}
	}

	/** Unlike `session/load`, `session/resume` does not replay the history. */
	async resumeSession(params: ResumeSessionRequest): Promise<ResumeSessionResponse> {
		return await this.openSavedSession(params, false);
	}

	private async openSavedSession(
		params: ResumeSessionRequest,
		replay: boolean,
	): Promise<ExtendedResumeSessionResponse> {
		const { sessionId } = params;
		if (!isSafeSessionId(sessionId)) {
			throw RequestError.invalidParams({ sessionId }, `Invalid session ID: ${sessionId}`);
		}
		validateInitialConfigOptions(params.configOptions);
		return await this.opening.run(
			sessionId,
			async () => await this.restoreSession(params, replay),
		);
	}

	/** Without a saved session, a new and empty session gets the requested ID. */
	private async restoreSession(
		params: ResumeSessionRequest,
		replay: boolean,
	): Promise<ExtendedResumeSessionResponse> {
		const { sessionId } = params;
		const cwd = path.resolve(params.cwd);
		// First, because a running turn still writes to the file.
		await this.closeSession({ sessionId });
		const saved = await this.readSavedSession(sessionId, cwd);
		const { session, response } = await this.createSession(
			sessionId,
			{ ...params, cwd },
			saved,
		);
		this.costs.schedule(session, [0]);

		return await this.notifier.deferUntilResponse(session, async () => {
			if (!saved) {
				this.logger.error(
					`[cursor-acp] Session file not found for sessionId: ${sessionId}, creating new session`,
				);
				await this.notifier.sendNotice(
					session,
					"warning",
					"Saved session not found",
					"The adapter started a new, empty session with the same ID.",
				);
				return response;
			}
			if (saved.moved) {
				if (session.backendSessionId) {
					await persistSessionMeta(session);
				} else {
					// The saved agent was not copied; its ID must not be used in this workspace.
					await this.messages.ensureLegacyBackendSessionId(session);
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
		const savedAgentId = isPendingAgentId(meta.backendSessionId)
			? undefined
			: meta.backendSessionId;
		const backendSessionId =
			sourceCwd === cwd
				? savedAgentId
				: await this.forkBackendSession({
						sessionId,
						sourceCwd,
						backendSessionId: savedAgentId,
						cwd,
					});
		return {
			filePath,
			moved: filePath !== storedPath || sourceCwd !== cwd,
			settings: meta,
			backendSessionId,
			costChatIds: meta.backendSessionIds,
			// Without a saved agent, the next prompt carries the visible history.
			historyPromptPrefix: backendSessionId
				? undefined
				: await buildHistoryPromptPrefix(filePath, sessionId),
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
		return await this.openSavedSession(params, true);
	}

	async authenticate(params: AuthenticateRequest): Promise<void> {
		if (params.methodId !== "cursor_login" && params.methodId !== "cursor-login") {
			throw RequestError.invalidParams(
				{ methodId: params.methodId },
				`Unsupported auth method: ${params.methodId}`,
			);
		}

		this.loggedInUntil = 0;
		const current = await this.auth.status({ verify: true });
		if (!current.loggedIn) {
			const status = await this.auth.ensureLoggedIn();
			if (!status.loggedIn) {
				throw RequestError.authRequired();
			}
			this.credentialsChanged();
		} else {
			void this.reportAuthStatus();
		}
		void this.refreshModels();
	}

	/** Clears what still depends on the earlier login. */
	private credentialsChanged(): void {
		this.loggedInUntil = 0;
		this.signInFailed = false;
		this.runner.credentialsChanged?.();
		void this.reportAuthStatus();
	}

	async authStatus(_params?: AuthStatusRequest): Promise<AuthStatusResponse> {
		this.sentAuthStatus = await this.readAuthStatus();
		return this.sentAuthStatus;
	}

	/** Tells the client about a status that differs from the last one it got. */
	private async reportAuthStatus(): Promise<void> {
		const report = ++this.authStatusReports;
		const status = await this.readAuthStatus();
		if (
			report !== this.authStatusReports ||
			status.state === "unknown" ||
			isDeepStrictEqual(status, this.sentAuthStatus)
		) {
			return;
		}
		this.sentAuthStatus = status;
		try {
			await this.client.authStatusUpdate(status);
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to report the auth status", error);
		}
	}

	/** The status for `auth/status` and `auth/status_update`. */
	private async readAuthStatus(): Promise<AuthStatusResponse> {
		try {
			const status = await this.auth.status({ verify: this.signInFailed });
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
		const closed = this.closeSession({ sessionId: params.sessionId });
		// A turn that ends later must not create the file again, also of a session that the
		// client closed earlier.
		const closing = this.closingSessions(params.sessionId);
		for (const { session } of closing) {
			session.deleted = true;
		}
		await closed;
		const active = closing.at(-1)?.session;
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
			await persistSessionMeta(active);
			await this.notifier.send(active, { sessionUpdate: "session_info_update", title });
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
		const active = params.sessionId ? this.sessions[params.sessionId] : undefined;
		let settings: SessionSettings;
		if (active) {
			settings = sessionSettings(active);
		} else if (params.sessionId) {
			const filePath = await findSessionFile(params.sessionId, params.cwd);
			if (!filePath) {
				throw RequestError.sessionNotFound(params.sessionId);
			}
			settings = withDefaultSettings(await readSessionMeta(filePath), this.defaults);
		} else {
			settings = withDefaultSettings({}, this.defaults);
		}

		const snapshot = createSessionState(
			{
				sessionId: params.sessionId ?? "options-snapshot",
				cwd: params.cwd,
				workspaceRoots: [params.cwd, ...(params.additionalDirectories ?? [])],
			},
			settings,
		);
		if (active) {
			snapshot.modelCatalog = active.modelCatalog;
		}
		let listed: CursorModelDescriptor[] = [];
		try {
			listed = await this.runner.listModels();
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to list models for session/options", error);
		}
		updateSessionModels(snapshot, listed);

		return {
			modes: availableModes(snapshot.modeId),
			configOptions: buildConfigOptions(snapshot, this.notifier.clientCapabilities),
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
		const message = toUserMessage(params);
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

		const turn = steerRunningTurn(session, message, this.logger);
		if (turn) {
			await this.notifier.sendNotice(session, "info", "Message added to the running turn");
			const result = await turn.done;
			return { stopReason: result.stopReason };
		}

		const generation = session.cancelGeneration;
		await this.notifier.sendNotice(
			session,
			"info",
			"Message queued",
			"The message runs after the current turn ends.",
		);
		while (session.cancelGeneration === generation && this.isOpen(session)) {
			// An earlier queued message can have started the next turn already.
			const nextTurn = steerRunningTurn(session, message, this.logger);
			if (nextTurn) {
				return { stopReason: (await nextTurn.done).stopReason };
			}
			if (!session.activeTurn) {
				return await this.runTurn(session, message);
			}
			await session.activeTurn.done.catch(() => undefined);
		}
		return { stopReason: "cancelled" };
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
		if (steerRunningTurn(session, toUserMessage(request), this.logger)) {
			return { outcome: "injected" };
		}
		if (!steerableTurn(session) && steeringIdleBehavior(params._meta) === "promptRequired") {
			return { outcome: "promptRequired", reason: "noRunningTurn" };
		}
		throw RequestError.methodNotFound(method);
	}

	/** Runs a turn. The session counts as busy from the first moment, before any wait. */
	private async runTurn(session: SessionState, message: UserMessage): Promise<PromptResponse> {
		const { turn, settle } = createPromptTurn();
		session.activeTurn = turn;
		const result = this.executeTurn(session, turn, message);
		settle(result);
		try {
			return await result;
		} finally {
			if (session.activeTurn === turn) {
				session.activeTurn = undefined;
			}
			this.costs.schedule(session, this.costRefreshDelaysMs);
		}
	}

	private async executeTurn(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
	): Promise<PromptResponse> {
		try {
			// Updates from before the turn must not arrive in the middle of it.
			await this.notifier.flush(session);
			const cursorMessage = await this.runSlashCommand(session, turn, message);
			let stopReason: PromptResponse["stopReason"] = "end_turn";
			if (cursorMessage) {
				await this.requireLogin();
				await recordUserText(session, message);
				turn.startHistory();
				if (!hasListedModels(session.modelCatalog)) {
					await this.refreshModelsInTurn(session, turn);
				}
				stopReason = await this.runWithApproval(session, turn, cursorMessage);
			}
			for (
				let followUp = takeFollowUp(turn);
				followUp && !turn.signal.aborted && stopReason !== "cancelled";
				followUp = takeFollowUp(turn)
			) {
				await this.requireLogin();
				stopReason = await this.runWithApproval(session, turn, followUp);
			}
			return { stopReason: turn.signal.aborted ? "cancelled" : stopReason };
		} catch (error) {
			turn.closed = true;
			if (turn.signal.aborted) {
				this.logger.warn?.("[cursor-acp] A cancelled turn failed", error);
				return { stopReason: "cancelled" };
			}
			if (turn.steered.some((entry) => entry.state === "run")) {
				await this.notifier.sendNotice(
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
			queueHistory(
				turn,
				async () => await recordReplyPart(session, turn.reply.take()),
				this.logger,
			);
			turn.startHistory();
			await turn.historyWrites;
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
			listModels: async () => await this.listModelsForCommand(session, turn),
			availableCommands: this.availableCommandsForSession(session),
			onModeChanged: async (modeId) => {
				await applySessionMode(session, modeId);
				await this.notifier.sendMode(session);
			},
			onModelChanged: async (modelId) => {
				await selectModel(session, modelId);
				await this.notifier.sendConfigOptions(session);
				await this.notifier.sendUsage(session);
			},
			onLoginChanged: async (change) => {
				this.credentialsChanged();
				if (change === "login") {
					await this.refreshModelsInTurn(session, turn);
				}
			},
			onLoginFound: () => void this.reportAuthStatus(),
			onSummarize: this.runner.summarizeChat
				? async () => await this.summarizeSession(session, turn)
				: undefined,
		});
		if (!handled.handled) {
			return expandSlashCommand(session, message);
		}

		await recordUserText(session, message);
		turn.startHistory();
		if (handled.responseText && !turn.signal.aborted) {
			await this.notifier.sendNow(session, {
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: handled.responseText },
				messageId: turn.reply.text(handled.responseText),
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
	): Promise<PromptResponse["stopReason"]> {
		const first = await this.messages.run(session, turn, message, false);
		if (first.stopReason === "cancelled" || turn.signal.aborted) {
			return "cancelled";
		}

		const rejected = first.rejectedToolCalls[0];
		if (
			first.stopReason !== "end_turn" ||
			!rejected ||
			(session.modeId !== "default" && session.modeId !== "auto-review")
		) {
			return first.stopReason;
		}

		await this.notifier.sendNotice(
			session,
			"warning",
			"Auto-review stopped a tool call",
			rejected.title,
		);
		const approved = await this.requestPermissionToRetry(session, turn, rejected);
		if (turn.signal.aborted) {
			return "cancelled";
		}
		if (approved === "reject") {
			return first.stopReason;
		}
		if (approved === "allow_always") {
			await applySessionMode(session, "yolo");
			await this.notifier.sendMode(session);
		}

		const retry = await this.messages.run(session, turn, message, true);
		return retry.stopReason;
	}

	async cancel(params: CancelNotification): Promise<void> {
		const session = this.sessions[params.sessionId];
		if (session) {
			cancelTurn(session);
		}
	}

	/** Stops the session and frees its Cursor agent. A later resume or load restores it. */
	async closeSession(params: CloseSessionRequest): Promise<CloseSessionResponse> {
		const session = this.sessions[params.sessionId];
		if (session) {
			delete this.sessions[params.sessionId];
			this.costs.stop(session);
			const turnEnded = session.activeTurn?.done;
			const closing: ClosingSession = { session, stopped: this.stopSession(session) };
			this.closing.add(closing);
			void Promise.allSettled([closing.stopped, turnEnded]).then(() =>
				this.closing.delete(closing),
			);
		}
		await Promise.all(this.closingSessions(params.sessionId).map(({ stopped }) => stopped));
		return {};
	}

	/** The oldest first. */
	private closingSessions(sessionId: string): ClosingSession[] {
		return [...this.closing].filter(({ session }) => session.sessionId === sessionId);
	}

	/** Cancels the running turn, waits a short time for its end, and frees the Cursor agent. */
	private async stopSession(session: SessionState): Promise<void> {
		await stopTurn(session);
		if (session.backendSessionId) {
			try {
				await this.runner.closeChat?.(session.backendSessionId);
			} catch (error) {
				this.logger.warn?.("[cursor-acp] Unable to close the Cursor agent", error);
			}
		}
	}

	/** Cancels every running turn, so that saved agents do not keep a run that never ends. */
	async dispose(): Promise<void> {
		const sessions = Object.values(this.sessions);
		for (const session of sessions) {
			this.costs.stop(session);
		}
		await Promise.all(sessions.map(async (session) => await stopTurn(session)));
		await this.runner.dispose?.();
	}

	async unstable_setSessionModel(
		params: LegacySetSessionModelRequest,
	): Promise<LegacySetSessionModelResponse | void> {
		const session = this.requireSession(params.sessionId);
		return await withConfigMutation(session, async () => {
			await applyConfigOption(session, "model", params.modelId);
			return {};
		});
	}

	async setSessionConfigOption(
		params: SetSessionConfigOptionRequest,
	): Promise<SetSessionConfigOptionResponse> {
		const session = this.requireSession(params.sessionId);
		const value =
			(params.configId === "fast" || params.configId === "thinking") &&
			typeof params.value === "boolean"
				? String(params.value)
				: params.value;
		if (typeof value !== "string") {
			throw RequestError.invalidParams(
				undefined,
				`Invalid value for config option ${params.configId}: ${String(params.value)}`,
			);
		}

		const response = await withConfigMutation(session, async () => {
			await applyConfigOption(session, params.configId, value);
			return {
				configOptions: buildConfigOptions(session, this.notifier.clientCapabilities),
			};
		});
		if (params.configId === "mode") {
			await this.notifier.sendMode(session);
		} else {
			await this.notifier.sendConfigOptions(session);
		}
		await this.notifier.sendUsage(session);
		return response;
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

		await applySessionMode(session, modeId);
		await this.notifier.sendMode(session);
		return {};
	}

	async readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse> {
		return await this.client.readTextFile(params);
	}

	async writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse> {
		return await this.client.writeTextFile(params);
	}

	/**
	 * Its notifications stay queued until `deferUntilResponse`, because the
	 * client does not know a new session before the response.
	 */
	private async createSession(
		sessionId: string,
		request: SessionRequest,
		initial: InitialSessionState = {},
	): Promise<{ session: SessionState; response: ExtendedResumeSessionResponse }> {
		const { cwd, additionalDirectories, mcpServers, configOptions } = request;
		const { backendSessionId } = initial;
		const session: SessionState = {
			...createSessionState(
				{
					sessionId,
					cwd,
					workspaceRoots: await this.resolveSessionWorkspaceRoots(
						cwd,
						additionalDirectories,
					),
				},
				withDefaultSettings(initial.settings ?? {}, this.defaults),
			),
			requestedSettings: initial.requestedSettings,
			mcpServers,
			backendSessionId,
			historyPromptPrefix: initial.historyPromptPrefix,
			costChatIds: new Set([
				...(initial.costChatIds ?? []),
				...(backendSessionId ? [backendSessionId] : []),
			]),
			title: initial.title,
		};

		this.sessions[sessionId] = session;

		await this.loadSessionSlashExtensions(session);
		await this.loadSessionModels(session);
		if (configOptions?.length) {
			await applyInitialConfigOptions(
				session,
				configOptions,
				this.notifier.clientCapabilities,
			);
		}
		await this.notifier.send(session, {
			sessionUpdate: "available_commands_update",
			availableCommands: this.availableCommandsForSession(session),
		});

		return {
			session,
			response: {
				models: legacySessionModels(session),
				modes: availableModes(session.modeId),
				configOptions: buildConfigOptions(session, this.notifier.clientCapabilities),
			},
		};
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
			await this.notifier.sendNotice(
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
			await this.notifier.sendNotice(
				session,
				"warning",
				"Custom skills not loaded",
				errorMessage(customSkills.reason),
			);
		}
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

	private async loadSessionModels(session: SessionState): Promise<void> {
		const listing = this.runner.listModels();
		let listed: CursorModelDescriptor[] = [];
		try {
			// Later requests to open the same session wait for this one.
			listed = await waitWithin(listing, MODEL_LIST_TIMEOUT_MS);
		} catch (error) {
			// Only a late answer gets here; a failed listing has nothing to add.
			void listing.then(
				() => this.refreshModels(),
				() => undefined,
			);
			this.logger.error("[cursor-acp] Unable to list models", error);
			await this.notifier.sendNotice(
				session,
				"warning",
				"Model list not refreshed",
				errorMessage(error),
			);
		}
		updateSessionModels(session, listed);
	}

	/**
	 * Lists the models again, for example after a login, and tells the client. Sessions with a
	 * running turn are left out, except those whose turn still waits for this.
	 */
	private async refreshModels(waiting: ReadonlySet<SessionState> = new Set()): Promise<void> {
		try {
			const listed = await this.runner.listModels();
			for (const session of Object.values(this.sessions)) {
				if (waiting.has(session) || !isBusy(session)) {
					updateSessionModels(session, listed);
					await this.notifier.sendConfigOptions(session);
				}
			}
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to refresh the models", error);
		}
	}

	/** Refreshes the models for a running turn, which goes on when the answer takes too long. */
	private async refreshModelsInTurn(
		session: SessionState,
		{ signal }: PromptTurn,
	): Promise<void> {
		const waiting = new Set([session]);
		try {
			await waitWithin(this.refreshModels(waiting), MODEL_LIST_TIMEOUT_MS, signal);
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to refresh the models in the turn", error);
		} finally {
			waiting.delete(session);
		}
	}

	/** The models for `/model`. Without a connection, these are the ones already known. */
	private async listModelsForCommand(
		session: SessionState,
		{ signal }: PromptTurn,
	): Promise<CursorModelDescriptor[]> {
		try {
			const listed = await waitWithin(
				this.runner.listModels(),
				MODEL_LIST_TIMEOUT_MS,
				signal,
			);
			updateSessionModels(session, listed);
			await this.notifier.sendConfigOptions(session);
		} catch (error) {
			if (!hasListedModels(session.modelCatalog)) {
				throw error;
			}
			this.logger.warn?.("[cursor-acp] Unable to list models for /model", error);
		}
		return session.modelCatalog;
	}

	private async summarizeSession(session: SessionState, turn: PromptTurn): Promise<string> {
		if (!this.runner.summarizeChat) {
			return "Conversation summarization is not available in this session.";
		}
		if (!session.backendSessionId) {
			return "Nothing to summarize yet. Send a message first.";
		}
		await this.requireLogin();
		const modeSettings = modeToRunnerOptions(session, false, this.logger);
		try {
			turn.signal.throwIfAborted();
			const result = await this.runner.summarizeChat({
				backendSessionId: session.backendSessionId,
				...runnerSessionOptions(session),
				reviewPolicy: modeSettings.reviewPolicy,
				signal: turn.signal,
				onEvent: async (event) => {
					const measured = measuredUsageFromEvent(event);
					if (measured) {
						await this.notifier.sendMeasuredUsage(session, measured);
						return;
					}
					await reportCompactionEvent(this.notifier, session, event);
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
			await finishUnclosedCompaction(this.notifier, session, turn, this.logger);
		}
	}

	private async requestPermissionToRetry(
		{ sessionId }: SessionState,
		{ signal }: PromptTurn,
		rejectedToolCall: RejectedToolCall,
	): Promise<"allow_once" | "allow_always" | "reject"> {
		const request: RequestPermissionRequest = {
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
		};
		let response: RequestPermissionResponse;
		try {
			response = await this.client.requestPermission(request, signal);
		} catch (error) {
			if (signal.aborted) {
				return "reject";
			}
			throw error;
		}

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

	private availableCommandsForSession(session: SessionState): AvailableCommand[] {
		return mergeAvailableSlashCommands(session.customSlashCommands, session.customSkills);
	}

	private isOpen(session: SessionState): boolean {
		return this.sessions[session.sessionId] === session;
	}

	private requireSession(sessionId: string): SessionState {
		const session = this.sessions[sessionId];
		if (!session) {
			throw RequestError.invalidParams({ sessionId }, `Session not found: ${sessionId}`);
		}

		return session;
	}
}
