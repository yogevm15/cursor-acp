import { type PromptResponse, RequestError, type Usage } from "@agentclientprotocol/sdk/unstable";
import { setTimeout as sleep } from "node:timers/promises";
import { withReplyMessageId } from "./assistant-reply.js";
import { finishUnclosedCompaction, reportCompactionEvent } from "./compaction.js";
import {
	addAcpUsage,
	estimateContextTokens,
	modelCallContextTokensFromEvent,
	toAcpUsage,
	turnUsageFromEvent,
} from "./context-usage.js";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import {
	type CachedToolUse,
	mapCursorEventToAcp,
	type RejectedToolCall,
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
import type { Logger } from "./utils.js";

/** What the events of one Cursor run have shown so far. */
interface RunProgress {
	toolsRan: boolean;
	usage?: Usage;
	rejectedToolCalls: RejectedToolCall[];
	toolUseCache: Record<string, CachedToolUse>;
	streamedShellOutput: Set<string>;
}

export interface MessageRunResult {
	stopReason: PromptResponse["stopReason"];
	rejectedToolCalls: RejectedToolCall[];
	usage?: Usage;
}

/**
 * Runs one message of a turn on the Cursor backend, with retries, and reports the events of
 * the run to the client.
 */
export class MessageRunner {
	constructor(
		private readonly runner: CursorRunner,
		private readonly client: CursorAcpClient,
		private readonly notifier: SessionNotifier,
		private readonly logger: Logger,
		/** Delay before each automatic retry; the length caps the retries. */
		private readonly retryDelaysMs: readonly number[],
		private readonly onSignInFailure: () => void,
	) {}

	/**
	 * Retries a rate-limited or interrupted run with backoff. Once a failed attempt has run
	 * tools, later attempts ask the model to continue instead of resending the prompt.
	 */
	async run(
		session: SessionState,
		turn: PromptTurn,
		message: UserMessage,
		forceRetry: boolean,
	): Promise<MessageRunResult> {
		let toolsRan = false;
		let usage: Usage | undefined;
		for (let retries = 0; ; retries++) {
			const attemptPrompt = toolsRan ? continuationPrompt(message.text) : message.text;
			try {
				const result = await this.runOnce(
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
				const delayMs = this.retryDelaysMs[retries];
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
		promptText: string,
		images: RunPromptOptions["images"],
		forceRetry: boolean,
	): Promise<MessageRunResult> {
		const progress: RunProgress = {
			toolsRan: false,
			rejectedToolCalls: [],
			toolUseCache: {},
			streamedShellOutput: new Set(),
		};
		const result = (stopReason: PromptResponse["stopReason"]): MessageRunResult => ({
			stopReason,
			rejectedToolCalls: progress.rejectedToolCalls,
			usage: progress.usage,
		});
		const modeSettings = modeToRunnerOptions(session, forceRetry, this.logger);

		await this.ensureLegacyBackendSessionId(session);
		// No wait after this check: from `activeRun` on, a cancellation stops the run itself.
		if (turn.signal.aborted) {
			return result("cancelled");
		}

		turn.reply.endStep();
		const run = this.runner.startPrompt({
			...runnerSessionOptions(session),
			backendSessionId: session.backendSessionId,
			prompt: (session.historyPromptPrefix ?? "") + promptText,
			newChatPromptPrefix: nestedWorkspaceSkillsPrompt(session.customSkills, session.cwd),
			images,
			modeId: modeSettings.modeId,
			reviewPolicy: modeSettings.reviewPolicy,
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
			await this.markHistoryReceived(session);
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

	private async handleRunEvent(
		session: SessionState,
		turn: PromptTurn,
		progress: RunProgress,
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
		const modelCallContextTokens = modelCallContextTokensFromEvent(event);
		if (modelCallContextTokens !== undefined) {
			session.contextTokensUsed = Math.round(modelCallContextTokens);
			await this.notifier.sendUsage(session);
			return;
		}
		const turnUsage = turnUsageFromEvent(event);
		if (turnUsage) {
			progress.usage = addAcpUsage(progress.usage, toAcpUsage(turnUsage.usage));
			session.contextTokensUsed = estimateContextTokens(turnUsage, session.contextTokensUsed);
			await this.notifier.sendUsage(session);
			return;
		}

		const supportsSubagents = this.notifier.clientCapabilities?.subagents != null;
		const mapped = mapCursorEventToAcp(event, {
			sessionId: session.sessionId,
			toolUseCache: progress.toolUseCache,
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
