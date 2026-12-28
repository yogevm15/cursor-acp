import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import type { CursorStreamEvent } from "./cursor-runner.js";
import {
	baseToolName,
	extractCursorToolPayload,
	isRejectedToolResult,
	stringArg,
	taskReplyText,
} from "./tools.js";
import { isObject, sanitizeToolCallId } from "./utils.js";

type SessionUpdate = SessionNotification["update"];
type SubagentState = NonNullable<
	Extract<SessionUpdate, { sessionUpdate: "subagent_update" }>["state"]
>;

const INTERNAL_ERROR_CODE = -32603;

/**
 * Exposes Cursor `task` tool calls as ACP v1 subagent sessions. The parent tool call stays
 * in place; this adds the child association, its work state, and the delegation messages.
 * Send these updates only when the client advertised `clientCapabilities.subagents`.
 */
export class SubagentTracker {
	/** Cursor subagent `agentId` to child session ID, so resumed tasks keep their child. */
	private readonly childByAgentId = new Map<string, string>();
	/** Parent tool call ID to child session ID, for children that still work. */
	private readonly running = new Map<string, string>();
	/**
	 * Parent tool call ID to the `messageId` of the delegated prompt. It stays after the call
	 * has ended, because a resumed turn can report the call again.
	 */
	private readonly promptIds = new Map<string, string>();
	/** Parent tool call ID to the streamed child reply `messageId`, when deltas arrived. */
	private readonly streamedReplyIds = new Map<string, string>();

	constructor(private readonly parentSessionId: string) {}

	get hasRunningChildren(): boolean {
		return this.running.size > 0;
	}

	handleEvent(event: CursorStreamEvent): SessionNotification[] {
		if (event.type === "subagent_delta") {
			return this.handleDelta(event);
		}
		if (event.type !== "tool_call") {
			return [];
		}
		const payload = extractCursorToolPayload(event.tool_call);
		if (!payload || baseToolName(payload.toolName) !== "task") {
			return [];
		}

		const rawCallId = typeof event.call_id === "string" ? event.call_id : "";
		const toolCallId = sanitizeToolCallId(rawCallId || "tool-call");
		// An update has the complete arguments of a call that started with partial ones.
		if (
			event.subtype === "started" ||
			(event.subtype === "updated" && this.running.has(toolCallId))
		) {
			return this.started(toolCallId, payload.args);
		}
		if (event.subtype === "completed") {
			return this.completed(toolCallId, payload.result);
		}
		return [];
	}

	/**
	 * Reports the final state of children whose task did not complete in the parent turn:
	 * `idle`/`cancelled` after a cancel, or `unknown` when the adapter stops observing them.
	 */
	stopAll(state: SubagentState): SessionNotification[] {
		const notifications = [...this.running.values()].map((childSessionId) =>
			this.stateUpdate(childSessionId, state),
		);
		this.running.clear();
		this.streamedReplyIds.clear();
		return notifications;
	}

	private handleDelta(event: CursorStreamEvent): SessionNotification[] {
		const rawCallId = typeof event.call_id === "string" ? event.call_id : "";
		if (!rawCallId || !isObject(event.task_update)) {
			return [];
		}
		const toolCallId = sanitizeToolCallId(rawCallId);
		const childSessionId = this.running.get(toolCallId);
		if (!childSessionId) {
			return [];
		}
		const update = event.task_update;
		if (update.type !== "text-delta" || typeof update.text !== "string" || !update.text) {
			return [];
		}
		const notifications: SessionNotification[] = [];
		let messageId = this.streamedReplyIds.get(toolCallId);
		if (!messageId) {
			messageId = this.messageId();
			this.streamedReplyIds.set(toolCallId, messageId);
			notifications.push(
				this.parentUpdate({
					sessionUpdate: "session_message",
					messageId,
					senderSessionId: childSessionId,
					recipientSessionId: this.parentSessionId,
				}),
			);
		}
		notifications.push(
			this.parentUpdate({
				sessionUpdate: "session_message_chunk",
				messageId,
				content: { type: "text", text: update.text },
			}),
		);
		return notifications;
	}

	private started(toolCallId: string, args: Record<string, unknown>): SessionNotification[] {
		const earlierChildId = this.running.get(toolCallId);
		const resumeId = stringArg(args.resume) ?? stringArg(args.agentId);
		const childSessionId =
			(resumeId ? this.childByAgentId.get(resumeId) : undefined) ??
			earlierChildId ??
			`${this.parentSessionId}:subagent:${toolCallId}`;
		if (resumeId) {
			this.childByAgentId.set(resumeId, childSessionId);
		}
		// A resumed background child now belongs to this call.
		for (const [callId, runningChildId] of this.running) {
			if (runningChildId === childSessionId) {
				this.running.delete(callId);
			}
		}
		this.running.set(toolCallId, childSessionId);

		const subagentType = isObject(args.subagentType) ? args.subagentType : undefined;
		const role = stringArg(subagentType?.name) ?? stringArg(subagentType?.kind);
		const notifications: SessionNotification[] = [];
		if (earlierChildId && earlierChildId !== childSessionId) {
			// The complete arguments resume another child, so the first one never ran.
			notifications.push(
				this.stateUpdate(earlierChildId, { state: "idle", stopReason: "cancelled" }),
			);
			this.promptIds.delete(toolCallId);
		}
		notifications.push(
			this.parentUpdate({
				sessionUpdate: "subagent_update",
				sessionId: childSessionId,
				title: stringArg(args.description) ?? "Subagent",
				...(role ? { description: role } : {}),
				state: { state: "running" },
			}),
		);

		const prompt = stringArg(args.prompt);
		if (prompt) {
			// The same ID replaces the partial prompt of an earlier message.
			const messageId = this.promptIds.get(toolCallId) ?? this.messageId();
			this.promptIds.set(toolCallId, messageId);
			notifications.push(
				this.parentUpdate({
					sessionUpdate: "session_message",
					messageId,
					senderSessionId: this.parentSessionId,
					recipientSessionId: childSessionId,
					content: [{ type: "text", text: prompt }],
				}),
			);
		}
		return notifications;
	}

	private completed(
		toolCallId: string,
		result: Record<string, unknown> | undefined,
	): SessionNotification[] {
		const childSessionId = this.running.get(toolCallId);
		if (!childSessionId) {
			return [];
		}
		const success = isObject(result?.success) ? result.success : undefined;
		const agentId = stringArg(success?.agentId);
		if (agentId) {
			this.childByAgentId.set(agentId, childSessionId);
		}
		if (success?.isBackground === true) {
			// Only the tool call ended; the child goes on and can still send text.
			return [];
		}
		this.running.delete(toolCallId);
		const alreadyStreamed = this.streamedReplyIds.delete(toolCallId);

		const outputText = taskReplyText(result);
		if (isRejectedToolResult(result) || isObject(result?.error)) {
			return [
				this.stateUpdate(childSessionId, {
					state: "idle",
					stopReason: "error",
					error: {
						code: INTERNAL_ERROR_CODE,
						message: outputText ?? "The subagent failed",
					},
				}),
			];
		}

		const notifications = [
			this.stateUpdate(childSessionId, { state: "idle", stopReason: "end_turn" }),
		];
		if (outputText && !alreadyStreamed) {
			notifications.push(
				this.parentUpdate({
					sessionUpdate: "session_message",
					messageId: this.messageId(),
					senderSessionId: childSessionId,
					recipientSessionId: this.parentSessionId,
					content: [{ type: "text", text: outputText }],
				}),
			);
		}
		return notifications;
	}

	private stateUpdate(childSessionId: string, state: SubagentState): SessionNotification {
		return this.parentUpdate({
			sessionUpdate: "subagent_update",
			sessionId: childSessionId,
			state,
		});
	}

	private parentUpdate(update: SessionUpdate): SessionNotification {
		return { sessionId: this.parentSessionId, update };
	}

	/** Unique across adapter restarts too, because clients keep the IDs of a session. */
	private messageId(): string {
		return `${this.parentSessionId}:subagent-message:${randomUUID()}`;
	}
}
