import { describe, expect, it } from "vitest";
import { sdkMessageToCursorStreamEvent } from "../cursor-sdk-event-adapter.js";

type SdkMessage = Parameters<typeof sdkMessageToCursorStreamEvent>[0];

function completedTool(name: string, result: unknown): SdkMessage {
	return {
		type: "tool_call",
		agent_id: "agent-1",
		run_id: "run-1",
		call_id: "call-1",
		name,
		args: {},
		status: "completed",
		result,
	};
}

describe("Cursor SDK event adapter", () => {
	it("maps an Auto Review denial to a rejected legacy tool result", () => {
		const events = sdkMessageToCursorStreamEvent({
			type: "tool_call",
			agent_id: "agent-1",
			run_id: "run-1",
			call_id: "call-1",
			name: "shell",
			args: { command: "example" },
			status: "error",
			result: { message: "Stopped at the auto-approval boundary" },
		});

		expect(events[0]).toMatchObject({
			type: "tool_call",
			subtype: "completed",
			call_id: "call-1",
			tool_call: {
				shellToolCall: {
					result: { rejected: { message: expect.stringContaining("auto-approval") } },
				},
			},
		});
	});

	it("unwraps the success and error results of the SDK", () => {
		const shell = sdkMessageToCursorStreamEvent({
			type: "tool_call",
			agent_id: "agent-1",
			run_id: "run-1",
			call_id: "call-3",
			name: "shell",
			args: { command: "ls" },
			status: "completed",
			result: { status: "success", value: { exitCode: 0, stdout: "a.txt\n", stderr: "" } },
		});
		const failed = sdkMessageToCursorStreamEvent({
			type: "tool_call",
			agent_id: "agent-1",
			run_id: "run-1",
			call_id: "call-4",
			name: "read",
			args: { path: "missing.txt" },
			status: "completed",
			result: { status: "error", error: "File not found" },
		});

		expect(shell[0]).toMatchObject({
			tool_call: {
				shellToolCall: { result: { success: { exitCode: 0, stdout: "a.txt\n" } } },
			},
		});
		expect(failed[0]).toMatchObject({
			tool_call: { readToolCall: { result: { error: { message: "File not found" } } } },
		});
	});

	it("preserves successful tool results", () => {
		const events = sdkMessageToCursorStreamEvent({
			type: "tool_call",
			agent_id: "agent-1",
			run_id: "run-1",
			call_id: "call-2",
			name: "read",
			args: { path: "README.md" },
			status: "completed",
			result: { content: "ok" },
		});

		expect(events[0]).toMatchObject({
			tool_call: { readToolCall: { result: { success: { content: "ok" } } } },
		});
	});

	it("looks for an approval denial only in the reason of a failure", () => {
		const resultOf = (error: unknown) =>
			sdkMessageToCursorStreamEvent(completedTool("shell", { status: "error", error }))[0]
				?.tool_call;
		const command = 'grep -r "cannot request interactive approval" .';

		expect(resultOf({ message: "Command timed out after 30000ms", command })).toMatchObject({
			shellToolCall: { result: { error: { command } } },
		});
		expect(
			resultOf({
				message: "Local SDK runs cannot request interactive approval for this command.",
				command: "rm x",
			}),
		).toMatchObject({ shellToolCall: { result: { rejected: { command: "rm x" } } } });
	});

	it("reports a shell command without a result as failed", () => {
		expect(sdkMessageToCursorStreamEvent(completedTool("shell", undefined))[0]).toMatchObject({
			tool_call: {
				shellToolCall: {
					result: { error: { message: expect.stringContaining("did not run") } },
				},
			},
		});
		expect(
			sdkMessageToCursorStreamEvent(completedTool("read", undefined))[0]?.tool_call,
		).toEqual({ readToolCall: { args: {} } });
	});

	it.each([Uint8Array.from([1, 2, 3]), "AQID"])(
		"returns the image data of an MCP result as base64 (%o)",
		(data) => {
			const [event] = sdkMessageToCursorStreamEvent(
				completedTool("mcp", {
					status: "success",
					value: {
						content: [
							{ text: { text: "ok" } },
							{ image: { data, mimeType: "image/png" } },
						],
						isError: false,
					},
				}),
			);
			expect(event?.tool_call).toEqual({
				mcpToolCall: {
					args: {},
					result: {
						success: {
							content: [
								{ text: { text: "ok" } },
								{ image: { data: "AQID", mimeType: "image/png" } },
							],
							isError: false,
						},
					},
				},
			});
		},
	);

	it("reports the warnings in status messages", () => {
		const statusEvents = (status: "RUNNING" | "FINISHED" | "ERROR", message?: string) =>
			sdkMessageToCursorStreamEvent({
				type: "status",
				agent_id: "agent-1",
				run_id: "run-1",
				status,
				...(message !== undefined ? { message } : {}),
			});

		expect(statusEvents("RUNNING", "Out of disk space")).toEqual([
			{ type: "warning", text: "Out of disk space" },
		]);
		expect(statusEvents("FINISHED", "Store error")).toEqual([
			{ type: "warning", text: "Store error" },
		]);
		expect(statusEvents("RUNNING")).toEqual([]);
		expect(statusEvents("ERROR", "Failed")).toEqual([]);
	});
});
