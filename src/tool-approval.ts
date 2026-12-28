import type {
	PermissionOption,
	ToolCallContent,
	ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import { runningToolInfo, terminalOutputMode, type ToolUseCache } from "./cursor-event-mapper.js";
import type { ToolApprovalDecision, ToolApprovalRequest } from "./cursor-runner.js";
import { applySessionMode } from "./session-config-options.js";
import type { SessionNotifier } from "./session-notifier.js";
import type { SessionState } from "./session-state.js";
import { diffContentFromUnifiedDiff } from "./tools.js";
import { errorMessage, type Logger, sanitizeToolCallId } from "./utils.js";

const PERMISSION_OPTIONS: PermissionOption[] = [
	{ kind: "allow_once", name: "Allow once", optionId: "allow_once" },
	{ kind: "allow_always", name: "Always allow", optionId: "allow_always" },
	{ kind: "reject_once", name: "Reject", optionId: "reject" },
];

function textContent(text: string): ToolCallContent {
	return { type: "content", content: { type: "text", text } };
}

/** Asks the user about the tool calls that Auto-review did not approve. */
export class ToolApprover {
	constructor(
		private readonly client: CursorAcpClient,
		private readonly notifier: SessionNotifier,
		private readonly logger: Logger,
	) {}

	/** `reportedCalls` holds the running tool calls that the client knows. */
	async decide(
		session: SessionState,
		reportedCalls: ToolUseCache,
		request: ToolApprovalRequest,
		signal: AbortSignal,
	): Promise<ToolApprovalDecision> {
		// "Always allow" for an earlier call and the user can both change a running turn to Yolo.
		if (session.modeId === "yolo" && !signal.aborted) {
			return { approved: true };
		}

		const toolCall = this.describe(reportedCalls, request);
		const { toolCallId } = toolCall;
		const isReported = () => Object.hasOwn(reportedCalls, toolCallId);
		let announced = false;
		let decision: ToolApprovalDecision;
		try {
			signal.throwIfAborted();
			if (!isReported()) {
				await this.notifier.sendNow(session, {
					sessionUpdate: "tool_call",
					status: "pending",
					...toolCall,
				});
				announced = true;
			}
			decision = await this.ask(session, toolCall, signal);
			signal.throwIfAborted();
		} catch (error) {
			if (!signal.aborted) {
				this.logger.error("[cursor-acp] Unable to ask for the approval of a tool", error);
			}
			decision = {
				approved: false,
				reason: signal.aborted
					? "The turn ended before the user approved this tool call"
					: `The user could not be asked for approval: ${errorMessage(error)}`,
			};
		}

		// Cursor does not report the tool calls of subagents, so no result would end this one.
		if (announced && !isReported()) {
			await this.endAnnouncedCall(session, toolCallId, decision);
		}
		return decision;
	}

	private describe(reportedCalls: ToolUseCache, request: ToolApprovalRequest) {
		const toolCallId = request.callId
			? sanitizeToolCallId(request.callId)
			: `approval-${randomUUID()}`;
		const reported = reportedCalls[toolCallId];
		const rawInput = { ...reported?.payload.args, ...request.args };
		// The client has the terminal of a shell call only after the call was reported.
		const terminalOutput = reported
			? terminalOutputMode(this.notifier.clientCapabilities?._meta)
			: undefined;
		const { title, kind, locations, content } = runningToolInfo(
			toolCallId,
			{ toolName: request.toolName, args: rawInput },
			terminalOutput,
		);
		const shown = [
			...(request.reason ? [textContent(request.reason)] : []),
			...(request.edit
				? diffContentFromUnifiedDiff(request.edit.path, request.edit.diff)
				: content),
		];
		return {
			toolCallId,
			title,
			kind,
			rawInput,
			...(locations ? { locations } : {}),
			...(shown.length > 0 ? { content: shown } : {}),
		};
	}

	private async ask(
		session: SessionState,
		toolCall: ToolCallUpdate,
		signal: AbortSignal,
	): Promise<ToolApprovalDecision> {
		const { outcome } = await this.client.requestPermission(
			{ sessionId: session.sessionId, toolCall, options: PERMISSION_OPTIONS },
			signal,
		);
		const answer = outcome.outcome === "selected" ? outcome.optionId : undefined;
		if (answer === "allow_always") {
			await applySessionMode(session, "yolo");
			await this.notifier.sendMode(session);
		}
		return answer === "allow_once" || answer === "allow_always"
			? { approved: true }
			: { approved: false, reason: "The user rejected this tool call" };
	}

	private async endAnnouncedCall(
		session: SessionState,
		toolCallId: string,
		decision: ToolApprovalDecision,
	): Promise<void> {
		try {
			await this.notifier.sendNow(session, {
				sessionUpdate: "tool_call_update",
				toolCallId,
				...(decision.approved
					? { status: "completed" }
					: { status: "failed", content: [textContent(decision.reason)] }),
			});
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Unable to report the end of a tool call", error);
		}
	}
}
