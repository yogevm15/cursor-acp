import type {
	PermissionOption,
	ToolCall,
	ToolCallContent,
	ToolCallUpdate,
} from "@agentclientprotocol/sdk/unstable";
import { randomUUID } from "node:crypto";
import path from "node:path";
import type { CursorAcpClient } from "./cursor-acp-client.js";
import {
	type ReportedToolCalls,
	runningToolInfo,
	shellTerminalMeta,
	terminalOutputMode,
} from "./cursor-event-mapper.js";
import type { ToolApprovalDecision, ToolApprovalRequest } from "./cursor-runner.js";
import { applySessionMode, withConfigMutation } from "./session-config-options.js";
import type { SessionNotifier } from "./session-notifier.js";
import type { SessionState } from "./session-state.js";
import { diffContentFromUnifiedDiff, stringArg } from "./tools.js";
import { errorMessage, type Logger, sanitizeToolCallId } from "./utils.js";

const PERMISSION_OPTIONS: PermissionOption[] = [
	{ kind: "allow_once", name: "Allow once", optionId: "allow_once" },
	{ kind: "allow_always", name: "Always allow", optionId: "allow_always" },
	{ kind: "reject_once", name: "Reject", optionId: "reject" },
];

function textContent(text: string): ToolCallContent {
	return { type: "content", content: { type: "text", text } };
}

/**
 * Shows a tool call that the run has not reported, because a client can only be asked about a
 * call that it knows. `firstReportMeta` goes only to a client that does not know the call.
 * Returns whether the call had to be shown.
 */
export async function announceToolCall(
	notifier: SessionNotifier,
	session: SessionState,
	{ toolUseCache, knownToolCalls }: ReportedToolCalls,
	toolCall: ToolCall,
	firstReportMeta?: ToolCall["_meta"],
): Promise<boolean> {
	const { toolCallId } = toolCall;
	if (Object.hasOwn(toolUseCache, toolCallId)) {
		return false;
	}
	const pending = { status: "pending" as const, ...toolCall };
	await notifier.sendNow(
		session,
		knownToolCalls.has(toolCallId)
			? { sessionUpdate: "tool_call_update", ...pending }
			: { sessionUpdate: "tool_call", ...pending, _meta: firstReportMeta },
	);
	knownToolCalls.add(toolCallId);
	return true;
}

/**
 * Ends an announced tool call, unless the run has reported it in the meantime. Cursor does not
 * report the tool calls of subagents, so no result would end them.
 */
export async function endAnnouncedToolCall(
	notifier: SessionNotifier,
	session: SessionState,
	{ toolUseCache }: ReportedToolCalls,
	update: ToolCallUpdate,
): Promise<void> {
	if (!Object.hasOwn(toolUseCache, update.toolCallId)) {
		await notifier.sendNow(session, { sessionUpdate: "tool_call_update", ...update });
	}
}

/** Asks the user about the tool calls that Auto-review did not approve. */
export class ToolApprover {
	constructor(
		private readonly client: CursorAcpClient,
		private readonly notifier: SessionNotifier,
		private readonly logger: Logger,
	) {}

	async decide(
		session: SessionState,
		calls: ReportedToolCalls,
		request: ToolApprovalRequest,
		signal: AbortSignal,
	): Promise<ToolApprovalDecision> {
		// "Always allow" for an earlier call and the user can both change a running turn to Yolo.
		if (session.modeId === "yolo" && !signal.aborted) {
			return { approved: true };
		}

		const toolCall = this.describe(session, calls, request);
		let announced = false;
		let decision: ToolApprovalDecision;
		try {
			signal.throwIfAborted();
			announced = await announceToolCall(
				this.notifier,
				session,
				calls,
				toolCall,
				// The run may still report the call and then send output to its terminal.
				shellTerminalMeta(
					toolCall.toolCallId,
					{ toolName: request.toolName, args: request.args },
					this.terminalOutput,
				),
			);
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

		if (announced) {
			await this.endAnnouncedCall(session, calls, toolCall.toolCallId, decision);
		}
		return decision;
	}

	private get terminalOutput() {
		return terminalOutputMode(this.notifier.clientCapabilities?._meta);
	}

	private describe(
		session: SessionState,
		{ toolUseCache }: ReportedToolCalls,
		request: ToolApprovalRequest,
	) {
		const toolCallId = request.callId
			? sanitizeToolCallId(request.callId)
			: `approval-${randomUUID()}`;
		const reported = toolUseCache[toolCallId];
		const rawInput = { ...reported?.payload.args, ...request.args };
		const { title, kind, locations, content } = runningToolInfo(
			toolCallId,
			{ toolName: request.toolName, args: rawInput },
			// The terminal of a call that the run does not report stays empty.
			reported ? this.terminalOutput : undefined,
		);
		const directory = stringArg(request.args.workingDirectory);
		const shown = [
			...(request.reason ? [textContent(request.reason)] : []),
			...(directory && path.relative(session.cwd, path.resolve(session.cwd, directory))
				? [textContent(`Runs in ${directory}`)]
				: []),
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
			await this.changeToYolo(session);
		}
		return answer === "allow_once" || answer === "allow_always"
			? { approved: true }
			: { approved: false, reason: "The user rejected this tool call" };
	}

	/** The user has approved the call, so a failure of the change must not refuse it. */
	private async changeToYolo(session: SessionState): Promise<void> {
		try {
			await withConfigMutation(session, async () => await applySessionMode(session, "yolo"));
			await this.notifier.sendMode(session);
		} catch (error) {
			this.logger.error("[cursor-acp] Unable to change the session to Yolo", error);
			await this.notifier.sendNotice(
				session,
				"warning",
				"Mode not changed to Yolo",
				"The session could not be saved. Only this tool call was approved.",
			);
		}
	}

	private async endAnnouncedCall(
		session: SessionState,
		calls: ReportedToolCalls,
		toolCallId: string,
		decision: ToolApprovalDecision,
	): Promise<void> {
		try {
			await endAnnouncedToolCall(this.notifier, session, calls, {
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
