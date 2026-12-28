import type { PermissionOption, ToolKind } from "@agentclientprotocol/sdk/unstable";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import { type ReportedToolCalls, runningToolInfo } from "./cursor-event-mapper.js";
import type { McpElicitationAnswer, McpElicitationRequest } from "./cursor-runner.js";
import type { SessionNotifier } from "./session-notifier.js";
import type { SessionState } from "./session-state.js";
import { announceToolCall, endAnnouncedToolCall } from "./tool-approval.js";
import { sanitizeToolCallId } from "./utils.js";

const STEP_OPTIONS: PermissionOption[] = [
	{ kind: "allow_once", name: "Continue", optionId: "continue" },
	{ kind: "reject_once", name: "Cancel", optionId: "cancel" },
];

/** Asks the user to do the browser step that an MCP server needs for a tool call. */
export class McpElicitor {
	constructor(
		private readonly client: CursorAcpClient,
		private readonly notifier: SessionNotifier,
	) {}

	async ask(
		session: SessionState,
		calls: ReportedToolCalls,
		request: McpElicitationRequest,
		signal: AbortSignal,
	): Promise<McpElicitationAnswer> {
		if (signal.aborted) {
			return "decline";
		}
		const toolCall = this.describe(calls, request);
		const announced = await announceToolCall(this.notifier, session, calls, toolCall);
		let answer: McpElicitationAnswer = "decline";
		try {
			answer = await this.askUser(session, toolCall, request, signal);
		} catch (error) {
			if (!signal.aborted) {
				throw error;
			}
		} finally {
			if (announced) {
				await endAnnouncedToolCall(this.notifier, session, calls, {
					toolCallId: toolCall.toolCallId,
					status: answer === "accept" ? "completed" : "failed",
				});
			}
		}
		return answer;
	}

	private describe(calls: ReportedToolCalls, request: McpElicitationRequest) {
		const { serverName, toolName } = request;
		const toolCallId = sanitizeToolCallId(request.callId);
		const payload = calls.toolUseCache[toolCallId]?.payload ?? {
			toolName: "mcp",
			args: { providerIdentifier: serverName, toolName },
		};
		const { title, kind } = runningToolInfo(toolCallId, payload, undefined);
		return { toolCallId, title, kind };
	}

	/**
	 * In ACP, "accept" only means that the user agreed to open the URL, and Cursor repeats the
	 * tool call as soon as it gets the answer. So the user says when the step is done.
	 */
	private async askUser(
		session: SessionState,
		toolCall: { toolCallId: string; title: string; kind: ToolKind },
		request: McpElicitationRequest,
		signal: AbortSignal,
	): Promise<McpElicitationAnswer> {
		const { sessionId } = session;
		const { serverName, elicitationId, url } = request;
		const { action } = await this.client.createElicitation(
			{
				mode: "url",
				sessionId,
				toolCallId: toolCall.toolCallId,
				elicitationId,
				url,
				message: `${serverName}: ${request.message}`,
			},
			signal,
		);
		if (action !== "accept") {
			return action === "cancel" ? "cancel" : "decline";
		}

		const text = `Finish the step for ${serverName} in the browser, then choose Continue.`;
		const { outcome } = await this.client.requestPermission(
			{
				sessionId,
				toolCall: {
					...toolCall,
					content: [{ type: "content", content: { type: "text", text } }],
				},
				options: STEP_OPTIONS,
			},
			signal,
		);
		if (outcome.outcome !== "selected" || outcome.optionId !== "continue") {
			return "cancel";
		}
		await this.client.completeElicitation({ elicitationId });
		return "accept";
	}
}
