import { describe, expect, it } from "vitest";
import type { ToolApprovalDecision } from "../cursor-runner.js";
import { readSessionMeta, sessionFilePath } from "../session-storage.js";
import {
	assistantText,
	deferred,
	failedResult,
	shellToolCall,
	startSession,
	successResult,
	useTempConfigDir,
} from "./agent-test-harness.js";
import { getSessionState } from "./test-support.js";

useTempConfigDir();

const neverAborted = new AbortController().signal;
const promptResent = { type: "system", subtype: "prompt_resent" };

function interruptedResult() {
	const result = failedResult("unavailable");
	return { ...result, resultEvent: { ...result.resultEvent, resumable: true } };
}

async function startWithRetries(clientCapabilities = {}) {
	return await startSession({ promptRetryDelaysMs: [0, 0] }, {}, clientCapabilities);
}

describe("retry of an interrupted turn", () => {
	it("resumes the turn until a run ends", async () => {
		const { prompt, legacyPromptCalls, setLegacyPromptHandler } = await startWithRetries();
		setLegacyPromptHandler(async () =>
			legacyPromptCalls.length < 3 ? interruptedResult() : successResult(),
		);

		await expect(prompt("fix")).resolves.toEqual({ stopReason: "end_turn" });
		await prompt("next");

		expect(legacyPromptCalls.map(({ resumeTurn }) => resumeTurn)).toEqual([
			false,
			true,
			true,
			false,
		]);
	});

	it("does not resume when the failed prompt started no run", async () => {
		const { prompt, legacyPromptCalls, setLegacyPromptHandler } = await startWithRetries();
		setLegacyPromptHandler(async () =>
			legacyPromptCalls.length === 1 ? failedResult("unavailable") : successResult(),
		);

		await prompt("fix");

		expect(legacyPromptCalls).toMatchObject([
			{ promptText: "fix", resumeTurn: false },
			{ promptText: "fix", resumeTurn: false },
		]);
	});

	it("starts a new prompt when the user changed to Plan during the turn", async () => {
		const { agent, sessionId, prompt, legacyPromptCalls, setLegacyPromptHandler } =
			await startWithRetries();
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			if (legacyPromptCalls.length > 1) {
				return successResult();
			}
			await onEvent?.(shellToolCall("t1", "completed"));
			await agent.setSessionMode({ sessionId, modeId: "plan" });
			return interruptedResult();
		});

		await prompt("fix");

		expect(legacyPromptCalls[1]).toMatchObject({
			promptText: expect.stringContaining("check the current state"),
			resumeTurn: false,
		});
	});

	it("shows a tool call that is reported again as an update of the first one", async () => {
		const { client, prompt, legacyPromptCalls, setLegacyPromptHandler } =
			await startWithRetries({ _meta: { terminal_output: true } });
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(shellToolCall("t1", "started"));
			await onEvent?.(shellToolCall("t1", "completed"));
			return legacyPromptCalls.length === 1 ? interruptedResult() : successResult();
		});

		await prompt("fix");

		const reports = client.updates.flatMap(({ update }) =>
			(update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") &&
			update.status
				? [update]
				: [],
		);
		expect(reports.map(({ sessionUpdate, status }) => [sessionUpdate, status])).toEqual([
			["tool_call", "in_progress"],
			["tool_call_update", "completed"],
			["tool_call_update", "in_progress"],
			["tool_call_update", "completed"],
		]);
		expect(reports[0]?._meta).toHaveProperty("terminal_info");
		expect(reports[2]?._meta).not.toHaveProperty("terminal_info");
	});

	it("shows the delegated prompt of a repeated subagent call once", async () => {
		const { client, prompt, legacyPromptCalls, setLegacyPromptHandler } =
			await startWithRetries({ subagents: {} });
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.({
				type: "tool_call",
				subtype: "started",
				call_id: "task-1",
				tool_call: { taskToolCall: { args: { description: "Explore", prompt: "Look" } } },
			});
			return legacyPromptCalls.length === 1 ? interruptedResult() : successResult();
		});

		await prompt("delegate");

		const messageIds = client.updates.flatMap(({ update }) =>
			update.sessionUpdate === "session_message" ? [update.messageId] : [],
		);
		expect(messageIds).toHaveLength(2);
		expect(new Set(messageIds).size).toBe(1);
	});

	it("asks for a known tool call without showing it a second time", async () => {
		const { client, prompt, legacyPromptCalls, setLegacyPromptHandler } =
			await startWithRetries();
		const decisions: Array<ToolApprovalDecision | undefined> = [];
		setLegacyPromptHandler(async (_prompt, { onEvent, onToolApproval }) => {
			if (legacyPromptCalls.length === 1) {
				await onEvent?.(shellToolCall("t1", "started"));
				await onEvent?.(shellToolCall("t1", "completed"));
				return interruptedResult();
			}
			decisions.push(
				await onToolApproval?.(
					{ callId: "t1", toolName: "shell", args: { command: "ls" } },
					neverAborted,
				),
			);
			return successResult();
		});

		await prompt("fix");

		expect(decisions).toEqual([{ approved: true }]);
		expect(
			client.updates.filter(({ update }) => update.sessionUpdate === "tool_call"),
		).toHaveLength(1);
	});

	it("sends the history and an added message again when nothing was saved", async () => {
		const session = await startWithRetries();
		const { agent, sessionId, legacyPromptCalls } = session;
		getSessionState(agent, sessionId).historyPromptPrefix = "Earlier. ";
		const steered = deferred();
		session.setSteerHandler(async () => "complete_delivered");
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			if (legacyPromptCalls.length === 1) {
				await onEvent?.(assistantText("Looking"));
				await steered.promise;
				return interruptedResult();
			}
			if (legacyPromptCalls.length === 2) {
				await onEvent?.(promptResent);
				expect(
					await readSessionMeta(sessionFilePath("/tmp/project", sessionId)),
				).toMatchObject({ backendSessionId: "pending-history" });
				await onEvent?.(assistantText("Looking again"));
			}
			return successResult();
		});

		const turn = session.prompt("fix");
		await expect.poll(() => legacyPromptCalls.length).toBe(1);
		await session.steer("and test");
		steered.resolve();
		await expect(turn).resolves.toEqual({ stopReason: "end_turn" });

		expect(legacyPromptCalls.map(({ promptText }) => promptText)).toEqual([
			"Earlier. fix",
			"Earlier. fix",
			"and test",
		]);
	});

	it("keeps an added message that the resumed turn has", async () => {
		const session = await startWithRetries();
		const steered = deferred();
		session.setSteerHandler(async () => "complete_delivered");
		session.setLegacyPromptHandler(async () => {
			if (session.legacyPromptCalls.length > 1) {
				return successResult();
			}
			await steered.promise;
			return interruptedResult();
		});

		const turn = session.prompt("fix");
		await expect.poll(() => session.legacyPromptCalls.length).toBe(1);
		await session.steer("and test");
		steered.resolve();
		await turn;

		expect(session.legacyPromptCalls).toHaveLength(2);
	});
});
