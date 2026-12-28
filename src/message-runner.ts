import { type PromptResponse, RequestError } from "@agentclientprotocol/sdk/unstable";
import { setTimeout as sleep } from "node:timers/promises";
import { withReplyMessageId } from "./assistant-reply.js";
import { finishUnclosedCompaction, reportCompactionEvent } from "./compaction.js";
import { estimateContextTokens, measuredUsageFromEvent } from "./context-usage.js";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import {
	mapCursorEventToAcp,
	type ReportedToolCalls,
	terminalOutputMode,
} from "./cursor-event-mapper.js";
import {
	continuationPrompt,
	CursorRunError,
	describeCursorFailure,
	failureFromResultEvent,
	failureFromThrown,
} from "./cursor-run-failure.js";
import type {
	CursorRunner,
	CursorStreamEvent,
	RunPromptOptions,
	RunPromptResult,
} from "./cursor-runner.js";
import { environmentKeyName } from "./cursor-sdk-config.js";
import { McpElicitor } from "./mcp-elicitation.js";
import { findParameterModelInCatalog } from "./model-id.js";
import { settlePendingSteers } from "./prompt-turn.js";
import type { SessionNotifier } from "./session-notifier.js";
import {
	modeToRunnerOptions,
	persistSessionMeta,
	type PromptTurn,
	runnerSessionOptions,
	type SessionState,
	type UserMessage,
} from "./session-state.js";
import { nestedWorkspaceSkillsPrompt } from "./skills.js";
import { SubagentTracker } from "./subagents.js";
import { ToolApprover } from "./tool-approval.js";
import type { Logger } from "./utils.js";

/** What the attempts to run one message have shown so far. */
interface MessageProgress extends ReportedToolCalls {
	toolsRan: boolean;
	streamedShellOutput: Set<string>;
	/** The earlier history that the first attempt had to send with the message. */
	historyPrefix?: string;
	/** Messages that were sent into the turn before this one started. */
	earlierSteers: number;
	/** Set when the last attempt stopped in a turn that the backend may continue. */
	interrupted?: { modeId: RunPromptOptions["modeId"] };
}

type StopReason = PromptResponse["stopReason"];

/**
 * Runs one message of a turn on the Cursor backend, with retries, and reports the events of
 * the run to the client.
 */
export class MessageRunner {
	private readonly approver: ToolApprover;
	private readonly elicitor: McpElicitor;

	constructor(
		private readonly runner: CursorRunner,
		private readonly client: CursorAcpClient,
		private readonly notifier: SessionNotifier,
		private readonly logger: Logger,
		/** Delay before each automatic retry; the length caps the retries. */
		private readonly retryDelaysMs: readonly number[],
		private readonly onSignInFailure: () => void,
	) {
		this.approver = new ToolApprover(client, notifier, logger);
		this.elicitor = new McpElicitor(client, notifier);
	}

	/**
	 * Retries a rate-limited or interrupted run with backoff. A retry continues the turn from
	 * its last saved step. When that is not possible, it resends the prompt, or asks the model
	 * to continue when tools have already run.
	 */
	async run(session: SessionState, turn: PromptTurn, message: UserMessage): Promise<StopReason> {
		const progress: MessageProgress = {
			toolsRan: false,
			toolUseCache: {},
			knownToolCalls: new Set(),
			streamedShellOutput: new Set(),
			historyPrefix: session.historyPromptPrefix,
			earlierSteers: turn.steered.length,
		};
		for (let retries = 0; ; retries++) {
			try {
				return await this.runOnce(session, turn, message, progress);
			} catch (error) {
				if (!(error instanceof CursorRunError)) {
					throw error;
				}
				const delayMs = this.retryDelaysMs[retries];
				if (!error.failure.retryable || delayMs === undefined) {
					throw await this.reportRunFailure(session, error, turn.toolsRan, retries);
				}
				if (!(await this.waitBeforeRetry(session, turn, error, delayMs, retries))) {
					return "cancelled";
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
		const maxRetries = this.retryDelaysMs.length;
		// One notice per turn; a notice for every quick retry would flood the client.
		if (retries === 0) {
			await this.notifier.sendNotice(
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
			this.onSignInFailure();
		}
		const modelName =
			findParameterModelInCatalog(session.modelCatalog, session.modelId)?.name ??
			session.modelId ??
			"auto";
		const { title, description } = describeCursorFailure(failure, {
			modelName,
			toolsRan,
			retries,
			environmentKey: environmentKeyName(),
		});
		await this.notifier.sendNotice(session, "error", title, description);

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

	private async runOnce(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
		progress: MessageProgress,
	): Promise<StopReason> {
		await this.ensureLegacyBackendSessionId(session);
		// No wait after this check: from `activeRun` on, a cancellation stops the run itself.
		if (turn.signal.aborted) {
			return "cancelled";
		}

		const { modeId, reviewPolicy } = modeToRunnerOptions(session, this.logger);
		// A resumed turn keeps its mode, so a change to Plan, for example, needs a new prompt.
		const resumeTurn =
			progress.interrupted !== undefined && progress.interrupted.modeId === modeId;
		progress.interrupted = undefined;
		// The runner sends the prompt of a resumed turn only when Cursor has nothing of the turn.
		const historyPrefix = resumeTurn ? progress.historyPrefix : session.historyPromptPrefix;
		const promptText = progress.toolsRan ? continuationPrompt(message.text) : message.text;

		turn.reply.endStep();
		const run = this.runner.startPrompt({
			...runnerSessionOptions(session),
			backendSessionId: session.backendSessionId,
			prompt: (historyPrefix ?? "") + promptText,
			resumeTurn,
			newChatPromptPrefix: nestedWorkspaceSkillsPrompt(session.customSkills, session.cwd),
			images: message.images,
			modeId,
			reviewPolicy,
			onEvent: async (event) => await this.handleRunEvent(session, turn, progress, event),
			// Yolo runs every call. In Plan and Ask, a call that needs an approval is refused.
			...(reviewPolicy === "auto-review" && !modeId
				? {
						onToolApproval: async (request, signal) =>
							await this.approver.decide(
								session,
								progress,
								request,
								AbortSignal.any([signal, turn.signal]),
							),
					}
				: {}),
			...(this.notifier.clientCapabilities?.elicitation?.url != null
				? {
						onMcpElicitation: async (request, signal) =>
							await this.elicitor.ask(
								session,
								progress,
								request,
								AbortSignal.any([signal, turn.signal]),
							),
					}
				: {}),
		});

		session.activeRun = run;

		let completed: RunPromptResult;
		try {
			completed = await run.completed;
		} catch (error) {
			await this.endRun(session, turn);
			if (turn.signal.aborted) {
				return "cancelled";
			}
			throw new CursorRunError(failureFromThrown(error));
		}
		await this.endRun(session, turn);
		if (turn.signal.aborted) {
			return "cancelled";
		}

		const resultEvent = completed.resultEvent;
		if (!resultEvent) {
			throw RequestError.internalError(undefined, "Cursor did not emit a result event");
		}

		const subtype = typeof resultEvent.subtype === "string" ? resultEvent.subtype : "";
		const isError = resultEvent.is_error === true;
		if (subtype === "success" && !isError) {
			await this.markHistoryReceived(session);
			return "end_turn";
		}

		const failure = failureFromResultEvent(resultEvent);
		if (
			subtype.includes("max_turn") ||
			subtype.includes("max_budget") ||
			subtype.includes("max_structured")
		) {
			return "max_turn_requests";
		}

		if (resultEvent.resumable === true) {
			progress.interrupted = { modeId };
		}
		throw new CursorRunError(failure);
	}

	async ensureLegacyBackendSessionId(session: SessionState): Promise<void> {
		if (session.backendSessionId) {
			return;
		}

		try {
			session.backendSessionId = await this.runner.createChat();
			await persistSessionMeta(session);
		} catch (error) {
			this.logger.error(
				"[cursor-acp] create-chat failed, using lazy backend session binding",
				error,
			);
		}
	}

	/** From now on the Cursor agent has the earlier history, so its ID can be saved. */
	private async markHistoryReceived(session: SessionState): Promise<void> {
		if (session.historyPromptPrefix) {
			session.historyPromptPrefix = undefined;
			await persistSessionMeta(session);
		}
	}

	/** Cursor saved nothing of the interrupted run, so it must get everything again. */
	private async handlePromptResent(
		session: SessionState,
		turn: PromptTurn,
		progress: MessageProgress,
	): Promise<void> {
		for (const entry of turn.steered.slice(progress.earlierSteers)) {
			if (entry.state === "delivered") {
				entry.state = "run";
			}
		}
		if (session.historyPromptPrefix !== progress.historyPrefix) {
			session.historyPromptPrefix = progress.historyPrefix;
			await persistSessionMeta(session);
		}
	}

	private async handleRunEvent(
		session: SessionState,
		turn: PromptTurn,
		progress: MessageProgress,
		event: CursorStreamEvent,
	): Promise<void> {
		if (event.type === "connection_state") {
			if (event.state === "reconnecting") {
				const attempt = typeof event.attempt === "number" ? event.attempt : 1;
				await this.notifier.sendNotice(
					session,
					"warning",
					"Cursor connection interrupted",
					`Reconnecting to Cursor (attempt ${attempt}).`,
				);
			} else if (event.state === "connected") {
				await this.notifier.sendNotice(session, "info", "Cursor connection restored");
			}
			return;
		}
		if (event.type === "warning") {
			await this.notifier.sendNotice(
				session,
				"warning",
				"Cursor warning",
				String(event.text),
			);
			return;
		}

		if (event.type === "system" && event.subtype === "prompt_resent") {
			await this.handlePromptResent(session, turn, progress);
			return;
		}

		// Any model output means the model received the history; a retry must not resend it.
		if (event.type !== "system" && event.type !== "result") {
			await this.markHistoryReceived(session);
		}
		if (event.type === "tool_call" && event.subtype !== "updated") {
			progress.toolsRan = true;
			turn.toolsRan = true;
			turn.reply.endStep();
		}
		if (event.type === "summary" || event.type === "summary_text") {
			await reportCompactionEvent(this.notifier, session, event);
			return;
		}
		if (
			event.type === "system" &&
			event.subtype === "init" &&
			typeof event.missing_session_id === "string"
		) {
			await this.notifier.sendNotice(
				session,
				"warning",
				"Cursor session not restored",
				"The saved Cursor agent was not found. The adapter started a new Cursor agent, so earlier context is missing.",
			);
		}
		const measured = measuredUsageFromEvent(event);
		if (measured) {
			const { contextTokens, counts, turnModelCalls } = measured;
			if (contextTokens !== undefined) {
				session.contextTokensUsed = contextTokens;
			} else if (turnModelCalls !== undefined) {
				session.contextTokensUsed = estimateContextTokens(
					counts,
					turnModelCalls,
					session.contextTokensUsed,
				);
			}
			await this.notifier.sendMeasuredUsage(session, measured);
			return;
		}

		const supportsSubagents = this.notifier.clientCapabilities?.subagents != null;
		const mapped = mapCursorEventToAcp(event, {
			sessionId: session.sessionId,
			toolUseCache: progress.toolUseCache,
			knownToolCalls: progress.knownToolCalls,
			logger: this.logger,
			terminalOutput: terminalOutputMode(this.notifier.clientCapabilities?._meta),
			streamedShellOutput: progress.streamedShellOutput,
			supportsPlanUpdate: this.notifier.clientCapabilities?.plan != null,
			supportsSubagents,
		});

		if (mapped.backendSessionId) {
			session.costChatIds.add(mapped.backendSessionId);
			if (mapped.backendSessionId !== session.backendSessionId) {
				session.backendSessionId = mapped.backendSessionId;
				await persistSessionMeta(session);
			}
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
		await finishUnclosedCompaction(this.notifier, session, turn, this.logger);
		await this.stopRunningSubagents(session, turn);
		await settlePendingSteers(turn);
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
}
