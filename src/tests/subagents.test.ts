import { describe, expect, it } from "vitest";
import type { CursorStreamEvent } from "../cursor-runner.js";
import { SubagentTracker } from "../subagents.js";

const SUBAGENT_MESSAGE_ID = /^parent:subagent-message:[0-9a-f-]{36}$/;

function taskStarted(callId: string, args: Record<string, unknown>): CursorStreamEvent {
	return {
		type: "tool_call",
		subtype: "started",
		call_id: callId,
		tool_call: { taskToolCall: { args } },
	};
}

function taskCompleted(
	callId: string,
	result: Record<string, unknown> | undefined,
): CursorStreamEvent {
	return {
		type: "tool_call",
		subtype: "completed",
		call_id: callId,
		tool_call: { taskToolCall: { args: {}, ...(result ? { result } : {}) } },
	};
}

describe("SubagentTracker", () => {
	it("announces a running child and reports the delegated prompt", () => {
		const tracker = new SubagentTracker("parent");
		const notifications = tracker.handleEvent(
			taskStarted("call-1", {
				description: "Explore tests",
				prompt: "Find the failing test",
				subagentType: { kind: "explore" },
			}),
		);

		expect(notifications).toEqual([
			{
				sessionId: "parent",
				update: {
					sessionUpdate: "subagent_update",
					sessionId: "parent:subagent:call-1",
					title: "Explore tests",
					description: "explore",
					state: { state: "running" },
				},
			},
			{
				sessionId: "parent",
				update: {
					sessionUpdate: "session_message",
					messageId: expect.stringMatching(SUBAGENT_MESSAGE_ID),
					senderSessionId: "parent",
					recipientSessionId: "parent:subagent:call-1",
					content: [{ type: "text", text: "Find the failing test" }],
				},
			},
		]);
		expect(tracker.hasRunningChildren).toBe(true);
	});

	it("reports idle end_turn and the child reply on success", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		const notifications = tracker.handleEvent(
			taskCompleted("call-1", { success: { agentId: "agent-9", text: "Done" } }),
		);

		expect(notifications.map((n) => n.update)).toEqual([
			{
				sessionUpdate: "subagent_update",
				sessionId: "parent:subagent:call-1",
				state: { state: "idle", stopReason: "end_turn" },
			},
			{
				sessionUpdate: "session_message",
				messageId: expect.stringMatching(SUBAGENT_MESSAGE_ID),
				senderSessionId: "parent:subagent:call-1",
				recipientSessionId: "parent",
				content: [{ type: "text", text: "Done" }],
			},
		]);
		expect(tracker.hasRunningChildren).toBe(false);
	});

	it("reports idle error when the task fails", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		const [notification] = tracker.handleEvent(
			taskCompleted("call-1", { error: { message: "boom" } }),
		);

		expect(notification?.update).toEqual({
			sessionUpdate: "subagent_update",
			sessionId: "parent:subagent:call-1",
			state: {
				state: "idle",
				stopReason: "error",
				error: { code: -32603, message: "boom" },
			},
		});
	});

	it("reuses the child session when a task resumes the same Cursor subagent", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		tracker.handleEvent(taskCompleted("call-1", { success: { agentId: "agent-9" } }));

		const [announcement] = tracker.handleEvent(
			taskStarted("call-2", { description: "Explore more", resume: "agent-9" }),
		);
		expect(announcement?.update).toMatchObject({
			sessionUpdate: "subagent_update",
			sessionId: "parent:subagent:call-1",
		});
	});

	it("replaces the title and prompt when the complete arguments arrive", () => {
		const tracker = new SubagentTracker("parent");
		const [, partialPrompt] = tracker.handleEvent(taskStarted("call-1", { prompt: "Find" }));
		const updates = tracker
			.handleEvent({
				...taskStarted("call-1", { description: "Explore", prompt: "Find the test" }),
				subtype: "updated",
			})
			.map((n) => n.update);

		expect(updates).toEqual([
			expect.objectContaining({ sessionId: "parent:subagent:call-1", title: "Explore" }),
			{
				...partialPrompt?.update,
				content: [{ type: "text", text: "Find the test" }],
			},
		]);
	});

	it("moves to the resumed child when only the complete arguments name it", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		tracker.handleEvent(taskCompleted("call-1", { success: { agentId: "agent-9" } }));
		tracker.handleEvent(taskStarted("call-2", {}));

		const updates = tracker
			.handleEvent({ ...taskStarted("call-2", { resume: "agent-9" }), subtype: "updated" })
			.map((n) => n.update);

		expect(updates).toEqual([
			{
				sessionUpdate: "subagent_update",
				sessionId: "parent:subagent:call-2",
				state: { state: "idle", stopReason: "cancelled" },
			},
			expect.objectContaining({
				sessionId: "parent:subagent:call-1",
				state: { state: "running" },
			}),
		]);
		expect(tracker.stopAll({ state: "unknown" })).toHaveLength(1);
	});

	it("ignores other tools and reports remaining children on stopAll", () => {
		const tracker = new SubagentTracker("parent");
		expect(
			tracker.handleEvent({
				type: "tool_call",
				subtype: "started",
				call_id: "x",
				tool_call: { shellToolCall: { args: { command: "ls" } } },
			}),
		).toEqual([]);

		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		expect(tracker.stopAll({ state: "idle", stopReason: "cancelled" })).toEqual([
			{
				sessionId: "parent",
				update: {
					sessionUpdate: "subagent_update",
					sessionId: "parent:subagent:call-1",
					state: { state: "idle", stopReason: "cancelled" },
				},
			},
		]);
		expect(tracker.hasRunningChildren).toBe(false);
	});

	it("streams live subagent text deltas via session_message_chunk without duplicating on finish", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));

		const firstDelta = tracker.handleEvent({
			type: "subagent_delta",
			call_id: "call-1",
			task_update: { type: "text-delta", text: "Hello " },
		});
		expect(firstDelta.map((n) => n.update.sessionUpdate)).toEqual([
			"session_message",
			"session_message_chunk",
		]);
		const messageId =
			firstDelta[0]?.update.sessionUpdate === "session_message"
				? firstDelta[0].update.messageId
				: undefined;
		expect(firstDelta[1]?.update).toEqual({
			sessionUpdate: "session_message_chunk",
			messageId,
			content: { type: "text", text: "Hello " },
		});

		const secondDelta = tracker.handleEvent({
			type: "subagent_delta",
			call_id: "call-1",
			task_update: { type: "text-delta", text: "world" },
		});
		expect(secondDelta).toEqual([
			{
				sessionId: "parent",
				update: {
					sessionUpdate: "session_message_chunk",
					messageId,
					content: { type: "text", text: "world" },
				},
			},
		]);

		const completed = tracker.handleEvent(
			taskCompleted("call-1", { success: { agentId: "agent-9", text: "Hello world" } }),
		);
		expect(completed.map((n) => n.update)).toEqual([
			{
				sessionUpdate: "subagent_update",
				sessionId: "parent:subagent:call-1",
				state: { state: "idle", stopReason: "end_turn" },
			},
		]);
	});

	it("reports the last assistant step of an SDK result as the child reply", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		const [, reply] = tracker.handleEvent(
			taskCompleted("call-1", {
				success: {
					conversationSteps: [
						{ assistantMessage: { text: "Looking" } },
						{ assistantMessage: { text: "Answer 42" } },
					],
					agentId: "agent-9",
					isBackground: false,
				},
			}),
		);

		expect(reply?.update).toMatchObject({
			sessionUpdate: "session_message",
			senderSessionId: "parent:subagent:call-1",
			content: [{ type: "text", text: "Answer 42" }],
		});
	});

	it("keeps a background child running after its tool call completes", () => {
		const tracker = new SubagentTracker("parent");
		tracker.handleEvent(taskStarted("call-1", { description: "Explore" }));
		expect(
			tracker.handleEvent(
				taskCompleted("call-1", { success: { agentId: "agent-9", isBackground: true } }),
			),
		).toEqual([]);
		expect(tracker.hasRunningChildren).toBe(true);

		const late = tracker.handleEvent({
			type: "subagent_delta",
			call_id: "call-1",
			task_update: { type: "text-delta", text: "Still here" },
		});
		expect(late.at(-1)?.update).toMatchObject({
			sessionUpdate: "session_message_chunk",
			content: { type: "text", text: "Still here" },
		});

		tracker.handleEvent(taskStarted("call-2", { resume: "agent-9" }));
		expect(tracker.stopAll({ state: "unknown" }).map((n) => n.update)).toEqual([
			{
				sessionUpdate: "subagent_update",
				sessionId: "parent:subagent:call-1",
				state: { state: "unknown" },
			},
		]);
	});
});
