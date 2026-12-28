import type { SDKMessage, ToolApprovalRequest as SdkApprovalRequest } from "@cursor/sdk";
import type { CursorStreamEvent, ToolApprovalRequest } from "./cursor-runner.js";
import { isObject } from "./utils.js";

/** The SDK has no result for a shell command that the permissions configuration blocked. */
const MISSING_SHELL_RESULT =
	"The command did not run: Cursor returned no result. The permissions configuration may block it.";

export function sdkToolNameToStreamEventKey(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length === 0) {
		return "toolToolCall";
	}
	return trimmed.endsWith("ToolCall") ? trimmed : `${trimmed}ToolCall`;
}

/** The SDK returns the images of MCP results as bytes, which JSON cannot carry. */
function withBase64Images(value: unknown): unknown {
	if (!isObject(value) || !Array.isArray(value.content)) {
		return value;
	}
	return {
		...value,
		content: value.content.map((item: unknown) =>
			isObject(item) && isObject(item.image) && item.image.data instanceof Uint8Array
				? {
						...item,
						image: {
							...item.image,
							data: Buffer.from(item.image.data).toString("base64"),
						},
					}
				: item,
		),
	};
}

/** The text of a tool result that is not an object. */
function textOf(value: unknown): string {
	return typeof value === "string" ? value : JSON.stringify(value);
}

/** SDK tool results are `{ status: "success", value }` or `{ status: "error", error }`. */
function unwrapSdkToolResult(result: unknown): { value: unknown; failed: boolean } | undefined {
	if (!isObject(result) || typeof result.status !== "string") {
		return undefined;
	}
	if (result.status === "success" && "value" in result) {
		return { value: withBase64Images(result.value), failed: false };
	}
	if (result.status === "error") {
		return { value: "error" in result ? result.error : result, failed: true };
	}
	return undefined;
}

/** Converts a result to the `{ success | error | rejected }` shape of the tool mapping. */
function normalizeToolResult(
	result: unknown,
	status: "running" | "completed" | "error",
): Record<string, unknown> | undefined {
	const unwrapped = unwrapSdkToolResult(result);
	const value = unwrapped ? unwrapped.value : result;
	const failed = status === "error" || unwrapped?.failed === true;
	if (value === undefined || value === null) {
		return failed ? { error: { message: "Tool call failed" } } : undefined;
	}
	if (!isObject(value)) {
		return { [failed ? "error" : "success"]: { message: textOf(value) } };
	}
	if (
		!unwrapped &&
		(isObject(value.success) || isObject(value.error) || isObject(value.rejected))
	) {
		return value;
	}
	return { [failed ? "error" : "success"]: value };
}

function buildToolCallPayload(message: Extract<SDKMessage, { type: "tool_call" }>) {
	const toolKey = sdkToolNameToStreamEventKey(message.name);
	const result =
		normalizeToolResult(message.result, message.status) ??
		(toolKey === "shellToolCall" && message.status === "completed"
			? { error: { message: MISSING_SHELL_RESULT } }
			: undefined);
	return {
		[toolKey]: {
			args: isObject(message.args) ? message.args : {},
			...(result ? { result } : {}),
		},
	};
}

export function sdkMessageToCursorStreamEvent(message: SDKMessage): CursorStreamEvent[] {
	switch (message.type) {
		case "system":
			return message.subtype === "init"
				? [
						{
							type: "system",
							subtype: "init",
							session_id: message.agent_id,
							...(message.model ? { model: message.model.id } : {}),
						},
					]
				: [];
		case "thinking":
			return message.text.length > 0
				? [{ type: "thinking", subtype: "delta", text: message.text }]
				: [];
		case "assistant":
			return [{ type: "assistant", message: message.message }];
		case "tool_call":
			return [
				{
					type: "tool_call",
					subtype: message.status === "running" ? "started" : "completed",
					call_id: message.call_id,
					tool_call: buildToolCallPayload(message),
				},
			];
		case "summary":
			return [
				{
					type: "summary",
					status: message.status,
					...(message.fallback ? { fallback: true } : {}),
				},
			];
		case "status":
			// The SDK reports an error status through the run result as well.
			return message.message?.trim() &&
				(message.status === "RUNNING" || message.status === "FINISHED")
				? [{ type: "warning", text: message.message }]
				: [];
		default:
			return [];
	}
}

export function sdkRunResultToCursorResultEvent(args: {
	status: "finished" | "error" | "cancelled";
	resultText?: string;
	errorText?: string;
	errorCode?: string;
	requestId?: string;
	retryable?: boolean;
	resumable?: boolean;
}): CursorStreamEvent {
	if (args.status === "finished") {
		return {
			type: "result",
			subtype: "success",
			is_error: false,
			...(args.resultText ? { result: args.resultText } : {}),
		};
	}
	if (args.status === "cancelled") {
		return { type: "result", subtype: "cancelled", is_error: false };
	}
	return {
		type: "result",
		subtype: "error",
		is_error: true,
		result: args.errorText ?? "Cursor SDK run failed",
		...(args.errorCode ? { error_code: args.errorCode } : {}),
		...(args.requestId ? { request_id: args.requestId } : {}),
		...(args.retryable !== undefined ? { retryable: args.retryable } : {}),
		...(args.resumable ? { resumable: true } : {}),
	};
}

/**
 * The file change of an approval request as a unified diff. The SDK gives the whole contents
 * of a new file. For an edit it gives the hunks without a header, with `...` between them and
 * a space after the marker of each line.
 */
function approvalDiff(isNewFile: boolean, change: string): string {
	if (isNewFile) {
		const lines = change.split("\n").map((line) => `+${line}`);
		return ["--- /dev/null", "+++ new", `@@ -0,0 +1,${lines.length} @@`, ...lines].join("\n");
	}
	return change
		.split("\n...\n")
		.map((hunk) => {
			const lines = hunk.split("\n").map((line) => line.slice(0, 1) + line.slice(2));
			const oldCount = lines.filter((line) => !line.startsWith("+")).length;
			const newCount = lines.filter((line) => !line.startsWith("-")).length;
			return [`@@ -1,${oldCount} +1,${newCount} @@`, ...lines].join("\n");
		})
		.join("\n");
}

function approvalOperation(
	request: SdkApprovalRequest,
): Pick<ToolApprovalRequest, "toolName" | "args" | "edit"> {
	switch (request.kind) {
		case "shell": {
			const { command, workingDirectory } = request;
			return { toolName: "shell", args: { command, workingDirectory } };
		}
		case "write":
			return {
				toolName: request.isNewFile ? "write" : "edit",
				args: { path: request.path },
				edit: {
					path: request.path,
					diff: approvalDiff(request.isNewFile, request.diff),
				},
			};
		case "delete":
		case "read":
			return { toolName: request.kind, args: { path: request.path } };
		case "mcp": {
			const { serverName, toolName, args } = request;
			return { toolName: "mcp", args: { providerIdentifier: serverName, toolName, args } };
		}
		default:
			// A newer SDK can add kinds. It refuses a call when the handler throws.
			throw new Error("The adapter does not know this kind of tool call");
	}
}

export function toolApprovalRequestFromSdk(request: SdkApprovalRequest): ToolApprovalRequest {
	const reason = "reason" in request ? request.reason : undefined;
	return {
		...approvalOperation(request),
		...(request.toolCallId ? { callId: request.toolCallId } : {}),
		...(reason ? { reason } : {}),
	};
}
