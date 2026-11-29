import { SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import type { CursorStreamEvent } from "./cursor-runner.js";
import { Logger, isObject, sanitizeToolCallId } from "./utils.js";
import {
	CursorToolPayload,
	extractCursorToolPayload,
	extractToolResultOutputText,
	isRejectedToolResult,
	baseToolName,
	markdownEscape,
	planEntriesFromCursorTodos,
	provisionalDiffContentFromFileToolArgs,
	shellToolPresentation,
	toolInfoFromCursorToolCall,
	toolUpdateFromCursorToolResult,
} from "./tools.js";

export interface CachedToolUse {
	toolCallId: string;
	payload: CursorToolPayload;
}

export interface RejectedToolCall {
	toolCallId: string;
	title: string;
	rawInput: Record<string, unknown>;
}

/**
 * How the client shows shell output: `terminal` for clients with the `terminal_output`
 * extension (Zed), `delta` for clients with `terminal_output_delta` (JetBrains Air), and
 * `undefined` for a code block in the tool call content.
 */
export type TerminalOutputMode = "terminal" | "delta" | undefined;

export function terminalOutputMode(clientMeta: unknown): TerminalOutputMode {
	if (!isObject(clientMeta)) {
		return undefined;
	}
	if (clientMeta.terminal_output_delta === true) {
		return "delta";
	}
	return clientMeta.terminal_output === true ? "terminal" : undefined;
}

export interface MappingContext {
	sessionId: string;
	toolUseCache: Record<string, CachedToolUse>;
	logger?: Logger;
	terminalOutput?: TerminalOutputMode;
	/** Tool call IDs that already emitted live shell output deltas. */
	streamedShellOutput?: Set<string>;
	/** True when the client advertised `clientCapabilities.plan`. */
	supportsPlanUpdate?: boolean;
}

export interface MappingResult {
	notifications: SessionNotification[];
	backendSessionId?: string;
	currentModeId?: string;
	rejectedToolCall?: RejectedToolCall;
}

function formatShellToolResponse(
	result: Record<string, unknown> | undefined,
	outputText: string | null,
): string {
	const text = outputText ?? "Command completed with no output.";
	const success = result && isObject(result.success) ? result.success : null;
	const exitCode = success && typeof success.exitCode === "number" ? success.exitCode : undefined;
	const signal =
		success && typeof success.signal === "string" && success.signal.length > 0
			? success.signal
			: undefined;

	let prefix = "";
	if (typeof exitCode === "number") {
		prefix += `Exited with code ${exitCode}.`;
	}
	if (signal) {
		prefix += `${prefix ? " " : ""}Signal \`${signal}\`. `;
	}
	if (prefix) {
		prefix += "Final output:\n\n";
	}

	return prefix ? `${prefix}${text}` : text;
}

function assistantTextChunks(event: CursorStreamEvent): string[] {
	const message = event.message;
	if (!isObject(message)) {
		return [];
	}
	const content = message.content;
	if (!Array.isArray(content)) {
		return [];
	}

	const chunks: string[] = [];
	for (const item of content) {
		if (
			item &&
			typeof item === "object" &&
			item.type === "text" &&
			typeof item.text === "string"
		) {
			chunks.push(item.text);
		}
	}
	return chunks;
}

function shellTerminalId(toolCallId: string): string {
	return `cursor-shell-${toolCallId}`;
}

/** A `delta` client gets the output from the terminal output delta, so no content. */
function shellResultContent(
	toolCallId: string,
	terminal: TerminalOutputMode,
	outputText: string | null,
): { content?: ToolCallContent[] } {
	if (terminal === "terminal") {
		return { content: [{ type: "terminal", terminalId: shellTerminalId(toolCallId) }] };
	}
	if (terminal === "delta") {
		return {};
	}
	const output = outputText?.trimEnd();
	return {
		content: [
			{
				type: "content",
				content: {
					type: "text",
					text: output
						? markdownEscape(output, "console")
						: "Command completed with no output.",
				},
			},
		],
	};
}

function shellExitMeta(
	toolCallId: string,
	result: Record<string, unknown> | undefined,
): {
	terminal_id: string;
	exit_code: number;
	signal: string | null;
} {
	const terminalId = shellTerminalId(toolCallId);
	const success = result && isObject(result.success) ? result.success : null;
	const error = result && isObject(result.error) ? result.error : null;
	const exitCodeSource = success ?? error;
	const exitCode =
		exitCodeSource && typeof exitCodeSource.exitCode === "number"
			? exitCodeSource.exitCode
			: error
				? 1
				: 0;
	const signal =
		success && typeof success.signal === "string" && success.signal.length > 0
			? success.signal
			: error && typeof error.signal === "string" && error.signal.length > 0
				? error.signal
				: null;

	return {
		terminal_id: terminalId,
		exit_code: exitCode,
		signal,
	};
}

export function mapCursorEventToAcp(
	event: CursorStreamEvent,
	context: MappingContext,
): MappingResult {
	const notifications: SessionNotification[] = [];
	const logger = context.logger ?? console;

	if (event.type === "system" && event.subtype === "init") {
		const backendSessionId =
			typeof event.session_id === "string" && event.session_id.length > 0
				? event.session_id
				: undefined;
		const permissionMode =
			typeof event.permissionMode === "string" && event.permissionMode.length > 0
				? event.permissionMode
				: undefined;

		return {
			notifications,
			backendSessionId,
			currentModeId: permissionMode,
		};
	}

	if (event.type === "thinking" && event.subtype === "delta") {
		const text = typeof event.text === "string" ? event.text : "";
		if (text.length > 0) {
			notifications.push({
				sessionId: context.sessionId,
				update: {
					sessionUpdate: "agent_thought_chunk",
					content: {
						type: "text",
						text,
					},
				},
			});
		}

		return { notifications };
	}

	if (event.type === "assistant") {
		for (const text of assistantTextChunks(event)) {
			notifications.push({
				sessionId: context.sessionId,
				update: {
					sessionUpdate: "agent_message_chunk",
					content: {
						type: "text",
						text,
					},
				},
			});
		}
		return { notifications };
	}

	if (event.type === "shell_output_delta") {
		const rawCallId = typeof event.call_id === "string" ? event.call_id : "";
		const content = typeof event.content === "string" ? event.content : "";
		const terminal = context.terminalOutput;
		if (!rawCallId || !content || !terminal) {
			return { notifications };
		}
		const toolCallId = sanitizeToolCallId(rawCallId);
		context.streamedShellOutput?.add(toolCallId);
		const output = {
			terminal_id: shellTerminalId(toolCallId),
			data: content,
		};
		notifications.push({
			sessionId: context.sessionId,
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId,
				_meta:
					terminal === "delta"
						? { terminal_output_delta: output }
						: { terminal_output: output },
			},
		});
		return { notifications };
	}

	if (event.type === "tool_call") {
		const rawCallId = typeof event.call_id === "string" ? event.call_id : "";
		const toolCallId = sanitizeToolCallId(rawCallId || "tool-call");
		const payload = extractCursorToolPayload(event.tool_call);

		if (!payload) {
			logger.error("[cursor-acp] Failed to parse tool_call payload", event);
			return { notifications };
		}

		if (event.subtype === "started") {
			context.toolUseCache[toolCallId] = {
				toolCallId,
				payload,
			};

			const shortToolName = baseToolName(payload.toolName);
			const isShellTool = shortToolName === "shell";
			const terminal = isShellTool ? context.terminalOutput : undefined;
			const shellPresentation = isShellTool
				? shellToolPresentation(
						payload.args,
						terminal === "terminal" ? shellTerminalId(toolCallId) : undefined,
					)
				: null;
			const info = isShellTool
				? {
						...toolInfoFromCursorToolCall(payload.toolName, payload.args),
						...shellPresentation,
					}
				: toolInfoFromCursorToolCall(payload.toolName, payload.args);
			const isFileMutationTool = shortToolName === "edit" || shortToolName === "write";
			const provisional = provisionalDiffContentFromFileToolArgs(
				payload.toolName,
				payload.args,
			);
			notifications.push({
				sessionId: context.sessionId,
				update: {
					sessionUpdate: "tool_call",
					toolCallId,
					status: isFileMutationTool || isShellTool ? "in_progress" : "pending",
					rawInput: payload.args,
					_meta: {
						cursorCli: {
							toolName: payload.toolName,
						},
						...(terminal
							? {
									terminal_info: {
										terminal_id: shellTerminalId(toolCallId),
										...(shellPresentation?.cwd
											? { cwd: shellPresentation.cwd }
											: {}),
									},
								}
							: {}),
					},
					...info,
					...(provisional.length > 0 ? { content: provisional } : {}),
				},
			});
			return { notifications };
		}

		if (event.subtype === "completed") {
			const cached = context.toolUseCache[toolCallId] ?? {
				toolCallId,
				payload,
			};

			const result = payload.result;
			const isShellTool = baseToolName(cached.payload.toolName) === "shell";
			const terminal = isShellTool ? context.terminalOutput : undefined;
			const status =
				isRejectedToolResult(result) || (result && isObject(result.error))
					? "failed"
					: "completed";

			const shellOutputText = isShellTool ? extractToolResultOutputText(result) : null;
			const shellToolResponseText =
				terminal === "terminal" ? formatShellToolResponse(result, shellOutputText) : null;
			const infoUpdate = isShellTool
				? shellResultContent(toolCallId, terminal, shellOutputText)
				: toolUpdateFromCursorToolResult(
						cached.payload.toolName,
						cached.payload.args,
						result,
					);

			const isTodoUpdate = baseToolName(cached.payload.toolName) === "updateTodos";
			const isCreatePlan = baseToolName(cached.payload.toolName) === "createPlan";
			const alreadyStreamedShell = context.streamedShellOutput?.has(toolCallId) === true;
			context.streamedShellOutput?.delete(toolCallId);
			if (terminal && !alreadyStreamedShell) {
				const output = {
					terminal_id: shellTerminalId(toolCallId),
					data: shellOutputText ?? "",
				};
				notifications.push({
					sessionId: context.sessionId,
					update: {
						sessionUpdate: "tool_call_update",
						toolCallId,
						_meta:
							terminal === "delta"
								? { terminal_output_delta: output }
								: { terminal_output: output },
					},
				});
			}
			// A client with terminal output deltas shows `rawOutput` as well, so it gets
			// the raw result only when no other field shows the result.
			const rawOutput = isShellTool
				? terminal === "delta"
					? undefined
					: (shellOutputText ?? "Command completed with no output.")
				: context.terminalOutput === "delta" && infoUpdate.content?.length
					? undefined
					: result;
			notifications.push({
				sessionId: context.sessionId,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId,
					status,
					...(rawOutput !== undefined ? { rawOutput } : {}),
					_meta: {
						cursorCli: {
							toolName: cached.payload.toolName,
							rawResult: isShellTool ? result : undefined,
						},
						...(terminal
							? {
									terminal_exit: shellExitMeta(toolCallId, result),
								}
							: {}),
						...(shellToolResponseText
							? {
									claudeCode: {
										toolName: cached.payload.toolName,
										toolResponse: [
											{
												type: "text",
												text: shellToolResponseText,
											},
										],
									},
								}
							: {}),
					},
					...infoUpdate,
				},
			});

			if (isTodoUpdate) {
				const entries = planEntriesFromCursorTodos(result, cached.payload.args);
				notifications.push({
					sessionId: context.sessionId,
					update: {
						sessionUpdate: "plan",
						entries,
					},
				});
			}

			if (
				isCreatePlan &&
				context.supportsPlanUpdate &&
				status === "completed" &&
				typeof cached.payload.args.plan === "string" &&
				cached.payload.args.plan.trim().length > 0
			) {
				notifications.push({
					sessionId: context.sessionId,
					update: {
						sessionUpdate: "plan_update",
						plan: {
							type: "markdown",
							planId: toolCallId,
							content: cached.payload.args.plan,
						},
					},
				});
			}

			delete context.toolUseCache[toolCallId];

			if (isRejectedToolResult(result)) {
				const info = toolInfoFromCursorToolCall(
					cached.payload.toolName,
					cached.payload.args,
				);
				return {
					notifications,
					rejectedToolCall: {
						toolCallId,
						title: info.title,
						rawInput: cached.payload.args,
					},
				};
			}

			return { notifications };
		}
	}

	return { notifications };
}
