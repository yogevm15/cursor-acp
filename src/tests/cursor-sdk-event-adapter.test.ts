import { describe, expect, it } from "vitest";
import {
	sdkMessageToCursorStreamEvent,
	toolApprovalRequestFromSdk,
} from "../cursor-sdk-event-adapter.js";
import { diffContentFromUnifiedDiff } from "../tools.js";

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

	it("reports a rejected shell command as failed, with the reason", () => {
		const error = { message: "The user rejected this tool call", command: "rm x" };
		expect(
			sdkMessageToCursorStreamEvent(completedTool("shell", { status: "error", error }))[0]
				?.tool_call,
		).toEqual({ shellToolCall: { args: {}, result: { error } } });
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

describe("toolApprovalRequestFromSdk", () => {
	it.each([
		[
			{
				kind: "shell",
				toolCallId: "call-1",
				command: "rm x",
				workingDirectory: "/repo",
				reason: "Deletes a file",
			},
			{
				callId: "call-1",
				toolName: "shell",
				args: { command: "rm x", workingDirectory: "/repo" },
				reason: "Deletes a file",
			},
		],
		[
			{ kind: "delete", path: "/repo/a.txt" },
			{ toolName: "delete", args: { path: "/repo/a.txt" } },
		],
		[
			{ kind: "read", path: "/etc/hosts", reason: "Outside of the workspace" },
			{
				toolName: "read",
				args: { path: "/etc/hosts" },
				reason: "Outside of the workspace",
			},
		],
		[
			{ kind: "mcp", serverName: "github", toolName: "merge", args: { pr: 1 } },
			{
				toolName: "mcp",
				args: { providerIdentifier: "github", toolName: "merge", args: { pr: 1 } },
			},
		],
	] as const)("converts a request %#", (request, expected) => {
		expect(toolApprovalRequestFromSdk(request)).toEqual(expected);
	});

	it("refuses a kind of request that it does not know", () => {
		expect(() => toolApprovalRequestFromSdk({ kind: "new" } as never)).toThrow(
			/does not know this kind/,
		);
	});

	function writeRequest(isNewFile: boolean, diff: string) {
		const path = "/repo/q.sql";
		const { toolName, edit } = toolApprovalRequestFromSdk({
			kind: "write",
			path,
			isNewFile,
			diff,
		});
		return { toolName, content: diffContentFromUnifiedDiff(path, edit!.diff) };
	}

	it("converts the headerless hunks of an edit", () => {
		const diff = [
			"  select 1",
			"- -- old",
			"+ ++ new",
			"  ",
			"...",
			"  tail",
			"+ ...",
			"+ @@ end",
		].join("\n");

		expect(writeRequest(false, diff)).toEqual({
			toolName: "edit",
			content: [
				{
					type: "diff",
					path: "/repo/q.sql",
					oldText: "select 1\n-- old\n",
					newText: "select 1\n++ new\n",
				},
				{
					type: "diff",
					path: "/repo/q.sql",
					oldText: "tail",
					newText: "tail\n...\n@@ end",
				},
			],
		});
	});

	it("shows a removed line that looks like the header of a new file", () => {
		const diff = ["  ctx", "- -- /dev/null", "- secret check", "+ evil"].join("\n");

		expect(writeRequest(false, diff).content).toEqual([
			{
				type: "diff",
				path: "/repo/q.sql",
				oldText: "ctx\n-- /dev/null\nsecret check",
				newText: "ctx\nevil",
			},
		]);
	});

	it("takes the diff of a new file as its contents", () => {
		const contents = "-- a\n\n@@ b\n";
		expect(writeRequest(true, contents)).toEqual({
			toolName: "write",
			content: [{ type: "diff", path: "/repo/q.sql", oldText: null, newText: contents }],
		});
	});
});
