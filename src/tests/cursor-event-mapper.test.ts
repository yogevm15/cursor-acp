import { describe, expect, it } from "vitest";
import type { SessionNotification } from "@agentclientprotocol/sdk/unstable";
import {
	type CachedToolUse,
	type MappingContext,
	mapCursorEventToAcp,
	terminalOutputMode,
} from "../cursor-event-mapper.js";
import { sdkMessageToCursorStreamEvent } from "../cursor-sdk-event-adapter.js";

type ToolCallNotificationUpdate = Extract<
	SessionNotification["update"],
	{ sessionUpdate: "tool_call" | "tool_call_update" }
> & {
	_meta?: {
		terminal_info?: Record<string, unknown>;
		terminal_output?: Record<string, unknown>;
		terminal_exit?: Record<string, unknown>;
	};
};

describe("cursor event mapper", () => {
	it("maps thinking delta", () => {
		const result = mapCursorEventToAcp(
			{ type: "thinking", subtype: "delta", text: "hello" },
			{ sessionId: "s1", toolUseCache: {} },
		);

		expect(result.notifications).toEqual([
			{
				sessionId: "s1",
				update: {
					sessionUpdate: "agent_thought_chunk",
					content: { type: "text", text: "hello" },
				},
			},
		]);
	});

	it("maps tool start and completion for a client with terminal output", () => {
		const cache: Record<string, CachedToolUse> = {};

		const started = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "call_1",
				tool_call: {
					shellToolCall: {
						args: { command: "pwd" },
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache, terminalOutput: "terminal" },
		);

		expect(started.notifications[0].update.sessionUpdate).toBe("tool_call");
		const startedUpdate = started.notifications[0].update as ToolCallNotificationUpdate;
		expect(startedUpdate.status).toBe("in_progress");
		expect(startedUpdate.kind).toBe("execute");
		expect(startedUpdate.title).toBe("pwd");
		expect(startedUpdate.content).toEqual([
			{ type: "terminal", terminalId: "cursor-shell-call_1" },
		]);
		expect(startedUpdate._meta?.terminal_info).toEqual({
			terminal_id: "cursor-shell-call_1",
		});

		const completed = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "completed",
				call_id: "call_1",
				tool_call: {
					shellToolCall: {
						args: { command: "pwd" },
						result: {
							success: { stdout: "/tmp\n" },
						},
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache, terminalOutput: "terminal" },
		);

		expect(completed.notifications[0].update.sessionUpdate).toBe("tool_call_update");
		expect(
			(completed.notifications[0].update as ToolCallNotificationUpdate)._meta
				?.terminal_output,
		).toEqual({
			terminal_id: "cursor-shell-call_1",
			data: "/tmp\n",
		});
		const update = completed.notifications[1].update as ToolCallNotificationUpdate;
		expect(update.status).toBe("completed");
		expect(update.content).toEqual([{ type: "terminal", terminalId: "cursor-shell-call_1" }]);
		expect(update._meta?.terminal_exit).toEqual({
			terminal_id: "cursor-shell-call_1",
			exit_code: 0,
			signal: null,
		});
	});

	it("maps tool errors to failed ACP updates", () => {
		const completed = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "completed",
				call_id: "call_error",
				tool_call: {
					readToolCall: {
						args: { path: "missing.txt" },
						result: { error: { message: "File not found" } },
					},
				},
			},
			{ sessionId: "s1", toolUseCache: {} },
		);

		const update = completed.notifications[0].update as ToolCallNotificationUpdate;
		expect(update.status).toBe("failed");
	});

	it("includes terminal cwd on shell tool start", () => {
		const cache: Record<string, CachedToolUse> = {};

		const started = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "call_2",
				tool_call: {
					shellToolCall: {
						args: { command: "npm test", workingDirectory: "/workspace/app" },
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache, terminalOutput: "terminal" },
		);

		const update = started.notifications[0].update as ToolCallNotificationUpdate;
		expect(update.content).toEqual([{ type: "terminal", terminalId: "cursor-shell-call_2" }]);
		expect(update._meta?.terminal_info).toEqual({
			terminal_id: "cursor-shell-call_2",
			cwd: "/workspace/app",
		});
	});

	function shellRun(context: { terminalOutput?: "terminal" | "delta" }) {
		const cache: Record<string, CachedToolUse> = {};
		const started = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "call_3",
				tool_call: { shellToolCall: { args: { command: "ls", description: "List" } } },
			},
			{ sessionId: "s1", toolUseCache: cache, ...context },
		);
		const completed = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "completed",
				call_id: "call_3",
				tool_call: {
					shellToolCall: {
						args: { command: "ls" },
						result: { success: { exitCode: 0, stdout: "a.txt\nb.txt\n" } },
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache, ...context },
		);
		return {
			started: started.notifications.map((n) => n.update as ToolCallNotificationUpdate),
			completed: completed.notifications.map((n) => n.update as ToolCallNotificationUpdate),
		};
	}

	it("shows shell output in a code block for a client without terminal output", () => {
		const { started, completed } = shellRun({});

		expect(started[0]?._meta?.terminal_info).toBeUndefined();
		expect(started[0]?.content).toEqual([
			{ type: "content", content: { type: "text", text: "List" } },
		]);
		expect(completed).toHaveLength(1);
		expect(completed[0]?.content).toEqual([
			{ type: "content", content: { type: "text", text: "```console\na.txt\nb.txt\n```" } },
		]);
		expect(completed[0]?.rawOutput).toBe("a.txt\nb.txt\n");
	});

	it("streams shell output as a terminal delta for JetBrains Air", () => {
		const { started, completed } = shellRun({ terminalOutput: "delta" });

		expect(started[0]?._meta?.terminal_info).toEqual({ terminal_id: "cursor-shell-call_3" });
		expect(started[0]?.content).toEqual([
			{ type: "content", content: { type: "text", text: "List" } },
		]);
		expect(completed[0]?._meta).toEqual({
			terminal_output_delta: { terminal_id: "cursor-shell-call_3", data: "a.txt\nb.txt\n" },
		});
		expect(completed[1]?.content).toBeUndefined();
		expect(completed[1]?.rawOutput).toBeUndefined();
		expect(completed[1]?._meta?.terminal_exit).toEqual({
			terminal_id: "cursor-shell-call_3",
			exit_code: 0,
			signal: null,
		});
	});

	it("reads the client terminal mode from the client capabilities", () => {
		expect(terminalOutputMode({ terminal_output_delta: true })).toBe("delta");
		expect(terminalOutputMode({ terminal_output: true })).toBe("terminal");
		expect(terminalOutputMode({})).toBeUndefined();
		expect(terminalOutputMode(undefined)).toBeUndefined();
	});

	it("shows SDK results of edits, searches, and todos", () => {
		const run = (name: string, args: Record<string, unknown>, value: unknown) => {
			const [event] = sdkMessageToCursorStreamEvent({
				type: "tool_call",
				agent_id: "a",
				run_id: "r",
				call_id: `${name}_1`,
				name,
				args,
				status: "completed",
				result: { status: "success", value },
			} as Parameters<typeof sdkMessageToCursorStreamEvent>[0]);
			return mapCursorEventToAcp(event!, { sessionId: "s1", toolUseCache: {} }).notifications;
		};

		const [edit] = run(
			"edit",
			{ path: "/w/notes.txt" },
			{
				linesAdded: 1,
				linesRemoved: 1,
				diffString:
					"--- a//w/notes.txt\n+++ b//w/notes.txt\n@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma",
			},
		);
		expect((edit!.update as ToolCallNotificationUpdate).content).toEqual([
			{
				type: "diff",
				path: "/w/notes.txt",
				oldText: "alpha\nbeta\ngamma",
				newText: "alpha\nBETA\ngamma",
			},
		]);

		const [created] = run(
			"edit",
			{ path: "/w/new.txt" },
			{ diffString: "--- /dev/null\n+++ b//w/new.txt\n@@ -1,0 +1 @@\n+hello" },
		);
		expect((created!.update as ToolCallNotificationUpdate).content).toEqual([
			{ type: "diff", path: "/w/new.txt", oldText: null, newText: "hello" },
		]);

		const [grep] = run(
			"grep",
			{ pattern: "beta", path: "/w" },
			{
				workspaceResults: {
					"/w": {
						type: "content",
						output: { matches: [{ file: "notes.txt", lineNumber: 2, line: "beta" }] },
					},
				},
			},
		);
		const grepUpdate = grep?.update as ToolCallNotificationUpdate;
		const [grepStart] = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "grep_2",
				tool_call: { grepToolCall: { args: { pattern: "beta", path: "/w" } } },
			},
			{ sessionId: "s1", toolUseCache: {} },
		).notifications;
		expect(grepStart?.update).toMatchObject({ kind: "search", title: 'Grep "beta" in /w' });
		expect(grepUpdate.content).toEqual([
			{ type: "content", content: { type: "text", text: "```\nnotes.txt:2: beta\n```" } },
		]);

		const [glob] = run("glob", { globPattern: "*.txt" }, { files: ["a.txt", "b.txt"] });
		expect((glob!.update as ToolCallNotificationUpdate).content).toEqual([
			{ type: "content", content: { type: "text", text: "```\na.txt\nb.txt\n```" } },
		]);

		const [, plan] = run(
			"updateTodos",
			{},
			{
				todos: [
					{ content: "Read", status: "completed" },
					{ content: "Edit", status: "inProgress" },
					{ content: "Skip", status: "cancelled" },
				],
				totalCount: 3,
			},
		);
		expect(plan?.update).toEqual({
			sessionUpdate: "plan",
			entries: [
				{ content: "Read", priority: "medium", status: "completed" },
				{ content: "Edit", priority: "medium", status: "in_progress" },
				{ content: "Skip", priority: "medium", status: "completed" },
			],
		});
	});

	it("maps edit tool start to in_progress with provisional diff when args allow", () => {
		const cache: Record<string, CachedToolUse> = {};

		const started = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "edit_1",
				tool_call: {
					editToolCall: {
						args: {
							path: "/proj/a.ts",
							old_string: "foo",
							new_string: "bar",
						},
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache },
		);

		const u = started.notifications[0].update as ToolCallNotificationUpdate;
		expect(u.status).toBe("in_progress");
		expect(u.kind).toBe("edit");
		expect(u.content).toEqual([
			{ type: "diff", path: "/proj/a.ts", oldText: "foo", newText: "bar" },
		]);
	});

	it("maps todo completion to plan", () => {
		const cache: Record<string, CachedToolUse> = {};

		mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "todo_1",
				tool_call: {
					updateTodosToolCall: {
						args: {},
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache },
		);

		const done = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "completed",
				call_id: "todo_1",
				tool_call: {
					updateTodosToolCall: {
						args: {},
						result: {
							success: {
								todos: [{ content: "Inspect repo", status: "TODO_STATUS_PENDING" }],
							},
						},
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache },
		);

		expect(done.notifications[0].update.sessionUpdate).toBe("tool_call_update");
		const todoUpdate = done.notifications[0].update;
		if (todoUpdate.sessionUpdate !== "tool_call_update") {
			throw new Error("Expected tool_call_update");
		}
		expect(todoUpdate.status).toBe("completed");
		expect(todoUpdate.rawOutput).toEqual({
			success: {
				todos: [{ content: "Inspect repo", status: "TODO_STATUS_PENDING" }],
			},
		});
		// The plan update shows the todos, so the tool call does not repeat them.
		expect(todoUpdate.content).toEqual([]);

		expect(done.notifications[1]).toEqual({
			sessionId: "s1",
			update: {
				sessionUpdate: "plan",
				entries: [{ content: "Inspect repo", priority: "medium", status: "pending" }],
			},
		});
	});

	it("streams live shell_output_delta without duplicating output on shell completion", () => {
		const cache: Record<string, CachedToolUse> = {};
		const streamedShellOutput = new Set<string>();
		mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "sh_1",
				tool_call: { shellToolCall: { args: { command: "echo hi" } } },
			},
			{
				sessionId: "s1",
				toolUseCache: cache,
				terminalOutput: "delta",
				streamedShellOutput,
			},
		);

		const delta = mapCursorEventToAcp(
			{
				type: "shell_output_delta",
				call_id: "sh_1",
				stream: "stdout",
				content: "hi\n",
			},
			{
				sessionId: "s1",
				toolUseCache: cache,
				terminalOutput: "delta",
				streamedShellOutput,
			},
		);
		expect(delta.notifications).toEqual([
			{
				sessionId: "s1",
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "sh_1",
					_meta: {
						terminal_output_delta: {
							terminal_id: "cursor-shell-sh_1",
							data: "hi\n",
						},
					},
				},
			},
		]);

		const done = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "completed",
				call_id: "sh_1",
				tool_call: {
					shellToolCall: {
						args: { command: "echo hi" },
						result: { success: { stdout: "hi\n", exitCode: 0 } },
					},
				},
			},
			{
				sessionId: "s1",
				toolUseCache: cache,
				terminalOutput: "delta",
				streamedShellOutput,
			},
		);
		// Only the completion status/exit update is sent, not a duplicate terminal_output_delta.
		expect(done.notifications).toHaveLength(1);
		expect(done.notifications[0]?.update).toMatchObject({
			sessionUpdate: "tool_call_update",
			status: "completed",
		});
	});

	it("emits markdown plan_update for createPlan when client supports plan updates", () => {
		const cache: Record<string, CachedToolUse> = {};
		mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "started",
				call_id: "plan_1",
				tool_call: { createPlanToolCall: { args: { plan: "# Plan\n- Step 1" } } },
			},
			{ sessionId: "s1", toolUseCache: cache, supportsPlanUpdate: true },
		);

		const done = mapCursorEventToAcp(
			{
				type: "tool_call",
				subtype: "completed",
				call_id: "plan_1",
				tool_call: {
					createPlanToolCall: {
						args: { plan: "# Plan\n- Step 1" },
						result: { success: {} },
					},
				},
			},
			{ sessionId: "s1", toolUseCache: cache, supportsPlanUpdate: true },
		);

		expect(done.notifications[1]).toEqual({
			sessionId: "s1",
			update: {
				sessionUpdate: "plan_update",
				plan: {
					type: "markdown",
					planId: "plan_1",
					content: "# Plan\n- Step 1",
				},
			},
		});
	});

	function toolEvent(
		subtype: "started" | "updated" | "completed",
		name: string,
		args: Record<string, unknown>,
		result?: Record<string, unknown>,
	) {
		return {
			type: "tool_call",
			subtype,
			call_id: "call_1",
			tool_call: { [`${name}ToolCall`]: { args, ...(result ? { result } : {}) } },
		};
	}

	function completeTool(
		name: string,
		args: Record<string, unknown>,
		result: Record<string, unknown>,
		context: Partial<MappingContext> = {},
	) {
		const mapped = mapCursorEventToAcp(toolEvent("completed", name, args, result), {
			sessionId: "s1",
			toolUseCache: {},
			...context,
		});
		return {
			...mapped,
			updates: mapped.notifications.map((n) => n.update as ToolCallNotificationUpdate),
		};
	}

	it("uses the complete arguments of a call that started with partial ones", () => {
		const context: MappingContext = {
			sessionId: "s1",
			toolUseCache: {},
			supportsPlanUpdate: true,
		};
		mapCursorEventToAcp(toolEvent("started", "createPlan", { plan: "# P" }), context);
		const { notifications } = mapCursorEventToAcp(
			toolEvent("completed", "createPlan", { plan: "# Plan" }, { success: {} }),
			context,
		);

		expect(notifications.map((n) => n.update)).toEqual([
			expect.objectContaining({
				content: [{ type: "content", content: { type: "text", text: "# Plan" } }],
			}),
			{
				sessionUpdate: "plan_update",
				plan: { type: "markdown", planId: "call_1", content: "# Plan" },
			},
		]);
	});

	it("updates the title, input, locations, and diff for better arguments", () => {
		const context: MappingContext = { sessionId: "s1", toolUseCache: {} };
		mapCursorEventToAcp(toolEvent("started", "edit", { path: "/a" }), context);
		const args = { path: "/a.ts", oldText: "foo", newText: "bar" };
		const { notifications } = mapCursorEventToAcp(toolEvent("updated", "edit", args), context);

		expect(notifications).toEqual([
			{
				sessionId: "s1",
				update: {
					sessionUpdate: "tool_call_update",
					toolCallId: "call_1",
					title: "Edit /a.ts",
					rawInput: args,
					locations: [{ path: "/a.ts" }],
					content: [{ type: "diff", path: "/a.ts", oldText: "foo", newText: "bar" }],
				},
			},
		]);
		expect(context.toolUseCache.call_1?.payload.args).toEqual(args);
	});

	it("reports every started tool as in progress", () => {
		const { notifications } = mapCursorEventToAcp(
			toolEvent("started", "task", { description: "Explore" }),
			{ sessionId: "s1", toolUseCache: {} },
		);
		expect(notifications[0]?.update).toMatchObject({ status: "in_progress" });
	});

	it("reports an MCP tool error as failed and keeps its content", () => {
		const { updates } = completeTool(
			"mcp",
			{},
			{ success: { content: [{ text: { text: "DB down" } }], isError: true } },
		);
		expect(updates[0]).toMatchObject({
			status: "failed",
			content: [{ content: { text: "```\nDB down\n```" } }],
		});
	});

	it("joins stdout and stderr, and prefers interleaved output", () => {
		const outputOf = (success: Record<string, unknown>) =>
			completeTool("shell", {}, { success }).updates[0]?.rawOutput;

		expect(outputOf({ stdout: "line1\n", stderr: "warn\n" })).toBe("line1\nwarn\n");
		expect(outputOf({ interleavedOutput: "hi\n", stdout: "", stderr: "" })).toBe("hi\n");
	});

	it("shows a non-zero exit code to a client without a terminal", () => {
		const silent = completeTool("shell", {}, { success: { exitCode: 1, stdout: "" } });
		expect(silent.updates[0]).toMatchObject({
			status: "completed",
			content: [{ content: { text: "Exited with code 1" } }],
			rawOutput: "Exited with code 1",
		});

		const noisy = completeTool("shell", {}, { success: { exitCode: 2, stdout: "o\n" } });
		expect(noisy.updates[0]?.content).toEqual([
			{
				type: "content",
				content: { type: "text", text: "```console\no\n```\nExited with code 2" },
			},
		]);
	});

	it("separates the exit code and the output in the terminal tool response", () => {
		const { updates } = completeTool(
			"shell",
			{},
			{ success: { exitCode: 2, signal: "SIGTERM", stdout: "o" } },
			{ terminalOutput: "terminal" },
		);
		expect(updates[1]?._meta).toMatchObject({
			claudeCode: {
				toolResponse: [
					{ text: "Exited with code 2. Signal `SIGTERM`. Final output:\n\no" },
				],
			},
		});
	});

	it("reports a rejected shell command with a failed exit code", () => {
		const { updates, rejectedToolCall } = completeTool(
			"shell",
			{ command: "rm x" },
			{ rejected: { message: "Not allowed" } },
			{ terminalOutput: "terminal" },
		);
		expect(updates[1]).toMatchObject({
			status: "failed",
			_meta: { terminal_exit: { exit_code: 1 } },
		});
		expect(rejectedToolCall).toEqual({
			toolCallId: "call_1",
			title: "rm x",
			rawInput: { command: "rm x" },
		});
	});

	it("adds the reason of a failure after streamed shell output", () => {
		const { updates } = completeTool(
			"shell",
			{},
			{ error: { message: "Command timed out after 30000ms", stdout: "partial" } },
			{ terminalOutput: "delta", streamedShellOutput: new Set(["call_1"]) },
		);
		expect(updates).toHaveLength(2);
		expect(updates[0]?._meta).toEqual({
			terminal_output_delta: {
				terminal_id: "cursor-shell-call_1",
				data: "\nCommand timed out after 30000ms\n",
			},
		});
	});

	it("limits the size of shell output in every field of the update", () => {
		const { updates } = completeTool(
			"shell",
			{},
			{ success: { exitCode: 0, stdout: "x".repeat(1_000_000) } },
		);
		expect(JSON.stringify(updates).length).toBeLessThan(201_000);
		expect(updates[0]?.rawOutput).toContain("... 900000 more characters");
		expect(updates[0]?._meta).toEqual({
			cursorCli: { toolName: "shellToolCall", rawResult: { success: { exitCode: 0 } } },
		});
	});

	it("sends a plan only for a todo update that was applied", () => {
		const args = { todos: [{ content: "B", status: "completed" }] };
		const planOf = (result: Record<string, unknown>, todoArgs: Record<string, unknown>) =>
			completeTool("updateTodos", todoArgs, result).notifications[1]?.update;

		expect(planOf({ error: { message: "nope" } }, args)).toBeUndefined();
		expect(planOf({ success: {} }, {})).toBeUndefined();
		expect(planOf({ success: {} }, args)).toMatchObject({ entries: [{ content: "B" }] });
		expect(planOf({ success: { todos: [] } }, args)).toEqual({
			sessionUpdate: "plan",
			entries: [],
		});
	});
});
