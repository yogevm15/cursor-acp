import { SessionNotification, ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import type { CursorStreamEvent } from "./cursor-runner.js";
import { Logger, isObject, sanitizeToolCallId } from "./utils.js";
import {
	type CursorToolPayload,
	type ToolInfo,
	baseToolName,
	extractCursorToolPayload,
	extractToolResultOutputText,
	markdownEscape,
	planEntriesFromCursorTodos,
	provisionalDiffContentFromFileToolArgs,
	shellToolPresentation,
	stringArg,
	toolInfoFromCursorToolCall,
	toolUpdateFromCursorToolResult,
	truncateResultText,
} from "./tools.js";

export interface CachedToolUse {
	toolCallId: string;
	payload: CursorToolPayload;
}

/** The running tool calls that were reported to the client, by their ACP tool call ID. */
export type ToolUseCache = Record<string, CachedToolUse>;

export interface ReportedToolCalls {
	toolUseCache: ToolUseCache;
	/** Every tool call that the client knows, also the ones that have ended. */
	knownToolCalls: Set<string>;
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
	toolUseCache: ToolUseCache;
	/** Every tool call that the client knows. A resumed turn can report a call again. */
	knownToolCalls?: Set<string>;
	logger?: Logger;
	terminalOutput?: TerminalOutputMode;
	/** Tool call IDs that already emitted live shell output deltas. */
	streamedShellOutput?: Set<string>;
	/** True when the client advertised `clientCapabilities.plan`. */
	supportsPlanUpdate?: boolean;
	/** True when the client advertised `clientCapabilities.subagents`. */
	supportsSubagents?: boolean;
}

export interface MappingResult {
	notifications: SessionNotification[];
	backendSessionId?: string;
}

function exitCodeText(result: Record<string, unknown> | undefined): string | undefined {
	const exitCode = isObject(result?.success) ? result.success.exitCode : undefined;
	return typeof exitCode === "number" && exitCode !== 0
		? `Exited with code ${exitCode}`
		: undefined;
}

/** The text for a shell command without output. */
function noOutputText(result: Record<string, unknown> | undefined): string {
	return exitCodeText(result) ?? "Command completed with no output.";
}

function formatShellToolResponse(
	result: Record<string, unknown> | undefined,
	outputText: string | null,
): string {
	const text = outputText ?? noOutputText(result);
	const success = isObject(result?.success) ? result.success : undefined;
	const parts: string[] = [];
	if (typeof success?.exitCode === "number") {
		parts.push(`Exited with code ${success.exitCode}.`);
	}
	if (typeof success?.signal === "string" && success.signal) {
		parts.push(`Signal \`${success.signal}\`.`);
	}
	return parts.length > 0 ? `${parts.join(" ")} Final output:\n\n${text}` : text;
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

function terminalOutputUpdate(
	context: MappingContext,
	toolCallId: string,
	data: string,
): SessionNotification {
	const output = { terminal_id: shellTerminalId(toolCallId), data };
	return {
		sessionId: context.sessionId,
		update: {
			sessionUpdate: "tool_call_update",
			toolCallId,
			_meta:
				context.terminalOutput === "delta"
					? { terminal_output_delta: output }
					: { terminal_output: output },
		},
	};
}

/** A `delta` client gets the output from the terminal output delta, so no content. */
function shellResultContent(
	toolCallId: string,
	terminal: TerminalOutputMode,
	result: Record<string, unknown> | undefined,
	outputText: string | null,
): { content?: ToolCallContent[] } {
	if (terminal === "terminal") {
		return { content: [{ type: "terminal", terminalId: shellTerminalId(toolCallId) }] };
	}
	if (terminal === "delta") {
		return {};
	}
	const output = outputText?.trimEnd();
	const exitCode = exitCodeText(result);
	const text = output
		? `${markdownEscape(output, "console")}${exitCode ? `\n${exitCode}` : ""}`
		: noOutputText(result);
	return { content: [{ type: "content", content: { type: "text", text } }] };
}

/** The error of a tool result, also when the tool was rejected. */
function toolFailure(
	result: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	return [result?.error, result?.rejected].find(isObject);
}

function failureReason(failure: Record<string, unknown> | undefined): string | undefined {
	return stringArg(failure?.message) ?? stringArg(failure?.reason) ?? stringArg(failure?.error);
}

function shellExitMeta(
	toolCallId: string,
	result: Record<string, unknown> | undefined,
): {
	terminal_id: string;
	exit_code: number;
	signal: string | null;
} {
	const failure = toolFailure(result);
	const source = isObject(result?.success) ? result.success : failure;
	return {
		terminal_id: shellTerminalId(toolCallId),
		exit_code: typeof source?.exitCode === "number" ? source.exitCode : failure ? 1 : 0,
		signal: typeof source?.signal === "string" && source.signal ? source.signal : null,
	};
}

const SHELL_OUTPUT_KEYS = new Set(["stdout", "stderr", "interleavedOutput"]);

/** The exit code and similar fields; other parts of the update carry the output. */
function withoutShellOutput(result: Record<string, unknown>): Record<string, unknown> {
	return Object.fromEntries(
		Object.entries(result)
			.filter(([key]) => !SHELL_OUTPUT_KEYS.has(key))
			.map(([key, value]) => [
				key,
				isObject(value) && !Array.isArray(value) ? withoutShellOutput(value) : value,
			]),
	);
}

/** What a client shows for a tool call that still runs. */
export function runningToolInfo(
	toolCallId: string,
	payload: CursorToolPayload,
	terminalOutput: TerminalOutputMode,
): ToolInfo {
	const info = toolInfoFromCursorToolCall(payload.toolName, payload.args);
	if (baseToolName(payload.toolName) === "shell") {
		const terminalId = terminalOutput === "terminal" ? shellTerminalId(toolCallId) : undefined;
		return { ...info, content: shellToolPresentation(payload.args, terminalId).content };
	}
	const diff = provisionalDiffContentFromFileToolArgs(payload.toolName, payload.args);
	return diff.length > 0 ? { ...info, content: diff } : info;
}

/** Creates the terminal of a shell call in the client. Only the first report of a call has it. */
export function shellTerminalMeta(
	toolCallId: string,
	{ toolName, args }: CursorToolPayload,
	terminalOutput: TerminalOutputMode,
) {
	if (baseToolName(toolName) !== "shell" || !terminalOutput) {
		return undefined;
	}
	const { cwd } = shellToolPresentation(args);
	return {
		terminal_info: { terminal_id: shellTerminalId(toolCallId), ...(cwd ? { cwd } : {}) },
	};
}

function mapToolCallStarted(
	toolCallId: string,
	payload: CursorToolPayload,
	context: MappingContext,
): MappingResult {
	context.toolUseCache[toolCallId] = { toolCallId, payload };
	const isKnown = context.knownToolCalls?.has(toolCallId) === true;
	context.knownToolCalls?.add(toolCallId);

	return {
		notifications: [
			{
				sessionId: context.sessionId,
				update: {
					sessionUpdate: isKnown ? "tool_call_update" : "tool_call",
					toolCallId,
					status: "in_progress",
					rawInput: payload.args,
					_meta: {
						cursorCli: { toolName: payload.toolName },
						...(isKnown
							? undefined
							: shellTerminalMeta(toolCallId, payload, context.terminalOutput)),
					},
					...runningToolInfo(toolCallId, payload, context.terminalOutput),
				},
			},
		],
	};
}

/** The start of a tool call can have incomplete arguments; this shows the complete ones. */
function mapToolCallUpdated(
	toolCallId: string,
	payload: CursorToolPayload,
	context: MappingContext,
): MappingResult {
	context.toolUseCache[toolCallId] = { toolCallId, payload };

	const { title, locations, content } = runningToolInfo(
		toolCallId,
		payload,
		context.terminalOutput,
	);
	return {
		notifications: [
			{
				sessionId: context.sessionId,
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId,
					title,
					rawInput: payload.args,
					...(locations ? { locations } : {}),
					...(content.length > 0 ? { content } : {}),
				},
			},
		],
	};
}

function mapToolCallCompleted(
	toolCallId: string,
	payload: CursorToolPayload,
	context: MappingContext,
): MappingResult {
	const notifications: SessionNotification[] = [];
	const { toolName, result } = payload;
	const args = { ...context.toolUseCache[toolCallId]?.payload.args, ...payload.args };
	delete context.toolUseCache[toolCallId];

	const shortToolName = baseToolName(toolName);
	const isShellTool = shortToolName === "shell";
	const terminal = isShellTool ? context.terminalOutput : undefined;
	const failure = toolFailure(result);
	const isMcpError =
		shortToolName === "mcp" && isObject(result?.success) && result.success.isError === true;
	const status = failure || isMcpError ? "failed" : "completed";

	const shellOutput = isShellTool ? extractToolResultOutputText(result) : null;
	const shellOutputText = shellOutput === null ? null : truncateResultText(shellOutput);
	const infoUpdate = isShellTool
		? shellResultContent(toolCallId, terminal, result, shellOutputText)
		: toolUpdateFromCursorToolResult(toolName, args, result, {
				supportsSubagents: context.supportsSubagents,
			});

	const alreadyStreamedShell = context.streamedShellOutput?.delete(toolCallId) === true;
	if (terminal && !alreadyStreamedShell) {
		notifications.push(terminalOutputUpdate(context, toolCallId, shellOutputText ?? ""));
	} else if (terminal) {
		// The streamed output does not say why the command failed, for example at a timeout.
		const reason = failureReason(failure);
		if (reason) {
			notifications.push(terminalOutputUpdate(context, toolCallId, `\n${reason}\n`));
		}
	}

	// A client with terminal output deltas shows `rawOutput` as well, so it gets
	// the raw result only when no other field shows the result.
	const rawOutput = isShellTool
		? terminal === "delta"
			? undefined
			: (shellOutputText ?? noOutputText(result))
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
					toolName,
					...(isShellTool && result ? { rawResult: withoutShellOutput(result) } : {}),
				},
				...(terminal ? { terminal_exit: shellExitMeta(toolCallId, result) } : {}),
				...(terminal === "terminal"
					? {
							claudeCode: {
								toolName,
								toolResponse: [
									{
										type: "text",
										text: formatShellToolResponse(result, shellOutputText),
									},
								],
							},
						}
					: {}),
			},
			...infoUpdate,
		},
	});

	if (shortToolName === "updateTodos" && status === "completed") {
		const entries = planEntriesFromCursorTodos(result, args);
		if (entries) {
			notifications.push({
				sessionId: context.sessionId,
				update: { sessionUpdate: "plan", entries },
			});
		}
	}

	if (
		shortToolName === "createPlan" &&
		context.supportsPlanUpdate &&
		status === "completed" &&
		typeof args.plan === "string" &&
		args.plan.trim().length > 0
	) {
		notifications.push({
			sessionId: context.sessionId,
			update: {
				sessionUpdate: "plan_update",
				plan: { type: "markdown", planId: toolCallId, content: args.plan },
			},
		});
	}

	return { notifications };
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
		return { notifications, backendSessionId };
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
		if (!rawCallId || !content || !context.terminalOutput) {
			return { notifications };
		}
		const toolCallId = sanitizeToolCallId(rawCallId);
		context.streamedShellOutput?.add(toolCallId);
		notifications.push(terminalOutputUpdate(context, toolCallId, content));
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

		switch (event.subtype) {
			case "started":
				return mapToolCallStarted(toolCallId, payload, context);
			case "updated":
				return mapToolCallUpdated(toolCallId, payload, context);
			case "completed":
				return mapToolCallCompleted(toolCallId, payload, context);
		}
	}

	return { notifications };
}
