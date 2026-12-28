import type { InteractionUpdate, SDKMessage } from "@cursor/sdk";
import { EventEmitter } from "node:events";
import { isDeepStrictEqual } from "node:util";
import { addTokenCounts, type TokenCounts, unreportedTokenCounts } from "./context-usage.js";
import type { CursorStreamEvent, RunPromptOptions, RunPromptResult } from "./cursor-runner.js";
import { sdkMessageToCursorStreamEvent } from "./cursor-sdk-event-adapter.js";
import { CursorTransportFailure } from "./cursor-transport-failure.js";
import { waitWithin } from "./utils.js";

/** The run never reports the tool calls of its subagents, so the wait for a report must end. */
const TOOL_CALL_REPORT_TIMEOUT_MS = 1_000;

type ToolCallMessage = Extract<SDKMessage, { type: "tool_call" }>;
type AssistantMessage = Extract<SDKMessage, { type: "assistant" }>;

/** Reports the messages and deltas of one SDK run as events, until it is closed. */
export class SdkRunOutput {
	private readonly events: CursorStreamEvent[] = [];
	private readonly closing = new AbortController();

	/** The last reported message of each tool call that has not ended. */
	private readonly openToolCalls = new Map<string, ToolCallMessage>();
	/** The complete arguments of each open tool call for which the SDK has sent them. */
	private readonly fullArgs = new Map<string, unknown>();
	/** Tool calls that the client knows, so that their deltas need no queue. */
	private readonly announcedToolCalls = new Set<string>();
	/** Emits the ID of a tool call when the client knows the call. */
	private readonly announcements = new EventEmitter();
	private readonly queuedDeltas = new Map<string, CursorStreamEvent[]>();

	private readonly modelCallIds = new Set<string>();
	/** Tokens of the current turn that were reported with its model calls. */
	private reportedTokens: TokenCounts | undefined;
	private readonly reportedWarnings = new Set<string>();

	/** Checks the assistant text after the last tool call for a transport diagnostic. */
	private replySegment = new CursorTransportFailure();
	private replySegmentEnded = false;

	/** `modelId` is the model of the run; the SDK does not say which one Auto selects. */
	constructor(
		private readonly onEvent: RunPromptOptions["onEvent"],
		private readonly modelId?: string,
	) {}

	get closed(): boolean {
		return this.closedSignal.aborted;
	}

	get closedSignal(): AbortSignal {
		return this.closing.signal;
	}

	/** Set when the final assistant text is only a transport diagnostic. */
	get transportFailure(): string | undefined {
		return this.replySegment.failure;
	}

	/** Drops everything that a run still reports after its prompt has ended. */
	close(): void {
		this.closing.abort();
	}

	/** Reports an event and keeps it for the result of the prompt. */
	async emit(event: CursorStreamEvent): Promise<void> {
		if (!this.closed) {
			this.events.push(event);
			await this.send(event);
		}
	}

	/** Reports a live event that is not part of the result. */
	async send(event: CursorStreamEvent): Promise<void> {
		if (!this.closed) {
			await this.onEvent?.(event);
		}
	}

	result(resultEvent: CursorStreamEvent): RunPromptResult {
		const failed = resultEvent.is_error === true;
		return {
			events: this.events,
			resultEvent,
			stderr: failed ? String(resultEvent.result) : "",
			exitCode: failed ? 1 : 0,
		};
	}

	/**
	 * The SDK awaits this before it queues the matching message, and the messages are read
	 * one at a time. So this must not wait for a message.
	 */
	async handleDelta(update: InteractionUpdate): Promise<void> {
		switch (update.type) {
			case "tool-call-started":
				this.modelCallIds.add(update.modelCallId);
				this.fullArgs.set(update.callId, update.toolCall.args);
				break;
			case "model-call-completed":
				this.reportedTokens = addTokenCounts(this.reportedTokens, update.usage);
				await this.emit({
					type: "usage",
					usage: update.usage,
					context_tokens: update.usage.inputTokens + update.usage.outputTokens,
					...(this.modelId && this.modelId !== "auto" ? { model: this.modelId } : {}),
				});
				break;
			case "turn-ended":
				await this.send({ type: "turn_ended" });
				await this.reportTurnTokens(update.usage);
				break;
			case "shell-tool-call-delta":
				await this.sendToolDelta(update.callId, {
					type: "shell_output_delta",
					call_id: update.callId,
					stream: update.stream,
					content: update.content,
				});
				break;
			case "tool-call-delta":
				await this.sendToolDelta(update.callId, {
					type: "subagent_delta",
					call_id: update.callId,
					task_update: update.taskUpdate,
				});
				break;
		}
	}

	async handleMessage(message: SDKMessage): Promise<void> {
		switch (message.type) {
			case "tool_call":
				this.replySegmentEnded = true;
				await this.handleToolCall(message);
				return;
			case "status":
				// The final status repeats a warning that the run already gave.
				if (message.message) {
					if (this.reportedWarnings.has(message.message)) {
						return;
					}
					this.reportedWarnings.add(message.message);
				}
				break;
			case "assistant":
				this.trackReply(message);
				break;
		}
		await this.emitMessage(message);
	}

	/** Reports the tokens of an ended turn that its model calls have not reported. */
	async reportTurnTokens(turn: TokenCounts | undefined): Promise<void> {
		const reported = this.reportedTokens;
		const modelCalls = this.modelCallIds.size + 1;
		this.reportedTokens = undefined;
		this.modelCallIds.clear();
		if (!turn) {
			return;
		}
		if (!reported) {
			await this.emit({ type: "usage", usage: turn, model_calls: modelCalls });
			return;
		}
		const rest = unreportedTokenCounts(turn, reported);
		if (rest) {
			await this.emit({ type: "usage", usage: rest });
		}
	}

	/**
	 * Resolves when the client knows the tool call, or after a short time. An approval request
	 * does not go through the message queue, so it can arrive before its tool call.
	 */
	async toolCallAnnounced(callId: string, signal: AbortSignal): Promise<void> {
		if (this.announcedToolCalls.has(callId)) {
			return;
		}
		let resolveAnnounced!: () => void;
		const announced = new Promise<void>((resolve) => {
			resolveAnnounced = resolve;
		});
		this.announcements.once(callId, resolveAnnounced);
		await waitWithin(announced, TOOL_CALL_REPORT_TIMEOUT_MS, signal).catch(() => undefined);
		this.announcements.off(callId, resolveAnnounced);
	}

	/** Ends the tool calls that are still running, because the run gives no result for them. */
	async closeOpenToolCalls(reason: string): Promise<void> {
		const open = [...this.openToolCalls.values()];
		this.openToolCalls.clear();
		for (const message of open) {
			await this.emitMessage({ ...message, status: "error", result: { message: reason } });
		}
	}

	private async emitMessage(message: SDKMessage): Promise<void> {
		for (const event of sdkMessageToCursorStreamEvent(message)) {
			await this.emit(event);
		}
	}

	private async handleToolCall(message: ToolCallMessage): Promise<void> {
		const callId = message.call_id;
		if (message.status !== "running") {
			this.openToolCalls.delete(callId);
			this.fullArgs.delete(callId);
			await this.releaseDeltas(callId);
			await this.emitMessage(message);
			return;
		}

		const reported = this.openToolCalls.get(callId);
		if (!reported) {
			this.openToolCalls.set(callId, message);
			await this.emitMessage(message);
			await this.releaseDeltas(callId);
			return;
		}

		// The SDK repeats the running message while the model still writes the arguments.
		// Only the complete arguments are worth an update; older messages can still be queued
		// when the SDK announces them.
		if (
			this.fullArgs.has(callId) &&
			isDeepStrictEqual(message.args, this.fullArgs.get(callId)) &&
			!isDeepStrictEqual(message.args, reported.args)
		) {
			this.openToolCalls.set(callId, message);
			for (const event of sdkMessageToCursorStreamEvent(message)) {
				await this.emit({ ...event, subtype: "updated" });
			}
		}
	}

	/** Deltas do not go through the message queue, so they can arrive before their tool call. */
	private async sendToolDelta(callId: string, event: CursorStreamEvent): Promise<void> {
		if (this.announcedToolCalls.has(callId)) {
			await this.send(event);
			return;
		}
		const queue = this.queuedDeltas.get(callId);
		if (queue) {
			queue.push(event);
		} else {
			this.queuedDeltas.set(callId, [event]);
		}
	}

	private async releaseDeltas(callId: string): Promise<void> {
		// A delta that arrives in the meantime joins the queue, which keeps the order.
		const queue = this.queuedDeltas.get(callId) ?? [];
		for (let event = queue.shift(); event; event = queue.shift()) {
			await this.send(event);
		}
		this.queuedDeltas.delete(callId);
		this.announcedToolCalls.add(callId);
		this.announcements.emit(callId);
	}

	private trackReply(message: AssistantMessage): void {
		if (this.replySegmentEnded) {
			this.replySegment = new CursorTransportFailure();
			this.replySegmentEnded = false;
		}
		for (const content of message.message.content) {
			if (content.type === "text") {
				this.replySegment.push(content.text);
			}
		}
	}
}
