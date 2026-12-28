import type { SDKMessage, TokenUsage } from "@cursor/sdk";
import type { CursorStreamEvent } from "./cursor-runner.js";
import { isObject } from "./utils.js";

const INTERACTIVE_APPROVAL_MARKERS = [
	"cannot request interactive approval",
	"auto-approval boundary",
	"approval required",
];

export function sdkToolNameToStreamEventKey(name: string): string {
	const trimmed = name.trim();
	if (trimmed.length === 0) {
		return "toolToolCall";
	}
	return trimmed.endsWith("ToolCall") ? trimmed : `${trimmed}ToolCall`;
}

function normalizeToolArgs(args: unknown): Record<string, unknown> {
	return isObject(args) ? args : {};
}

function containsApprovalDenial(value: unknown): boolean {
	if (typeof value === "string") {
		const normalized = value.toLowerCase();
		return INTERACTIVE_APPROVAL_MARKERS.some((marker) => normalized.includes(marker));
	}
	if (Array.isArray(value)) {
		return value.some(containsApprovalDenial);
	}
	if (isObject(value)) {
		return Object.values(value).some(containsApprovalDenial);
	}
	return false;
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
		return { value: result.value, failed: false };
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
	if (failed && containsApprovalDenial(value)) {
		return { rejected: isObject(value) ? value : { message: textOf(value) } };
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
	const node: Record<string, unknown> = {
		args: normalizeToolArgs(message.args),
	};
	const result = normalizeToolResult(message.result, message.status);
	if (result) {
		node.result = result;
	}
	return { [sdkToolNameToStreamEventKey(message.name)]: node };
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
		default:
			return [];
	}
}

export function sdkUsageToCursorUsageEvent(
	usage: TokenUsage,
	modelCalls: number,
	exactContextTokens?: number,
): CursorStreamEvent {
	return {
		type: "usage",
		usage,
		model_calls: modelCalls,
		...(exactContextTokens !== undefined ? { exact_context_tokens: exactContextTokens } : {}),
	};
}

export function sdkRunResultToCursorResultEvent(args: {
	status: "finished" | "error" | "cancelled";
	resultText?: string;
	errorText?: string;
	errorCode?: string;
	requestId?: string;
	retryable?: boolean;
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
	};
}
