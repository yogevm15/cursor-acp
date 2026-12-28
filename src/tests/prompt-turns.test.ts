import { describe, expect, it, vi } from "vitest";
import type {
	CursorStreamEvent,
	SummarizeChatOptions,
	ToolApprovalRequest,
} from "../cursor-runner.js";
import type { CursorModelDescriptor } from "../model-types.js";
import { findSessionFile, readSessionMeta, sessionFilePath } from "../session-storage.js";
import {
	assistantText,
	chunkMessageIds,
	deferred,
	failedResult,
	historyLines,
	isAgentText,
	notices,
	rejectedToolCall,
	shellToolCall,
	startSession,
	successResult,
	updateKinds,
	usage,
	useTempConfigDir,
	waitForScheduledUpdates,
	withoutLongWaits,
} from "./agent-test-harness.js";
import { getSessionState, initRequest } from "./test-support.js";

useTempConfigDir();

type Session = Awaited<ReturnType<typeof startSession>>;

const neverAborted = new AbortController().signal;

function approvalRequest(fields: Partial<ToolApprovalRequest> = {}): ToolApprovalRequest {
	return { callId: "t1", toolName: "shell", args: { command: "rm a.txt" }, ...fields };
}

/** Resolves when the signal is aborted, like an SDK call that supports cancellation. */
async function rejectOnAbort(signal: AbortSignal | undefined): Promise<never> {
	return await new Promise((_resolve, reject) => {
		signal!.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
	});
}

describe("cancellation before the Cursor run starts", () => {
	it.each([
		["session/cancel", ({ agent, sessionId }: Session) => agent.cancel({ sessionId })],
		["session/close", ({ agent, sessionId }: Session) => agent.closeSession({ sessionId })],
	] as const)("starts no run after %s during the login check", async (_name, stop) => {
		const login = deferred();
		const session = await startSession({ authStatusBlocker: login.promise });

		const turn = session.prompt("first");
		const stopped = stop(session);
		login.resolve();

		await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
		await stopped;
		expect(session.legacyPromptCalls).toHaveLength(0);
		expect(await historyLines("/tmp/project", session.sessionId)).toEqual(["user: first"]);
	});

	it("approves no tool call after a cancellation during the change to Yolo", async () => {
		const session = await startSession();
		const { agent, client, sessionId } = session;
		const decisions: unknown[] = [];
		session.setLegacyPromptHandler(async (_prompt, { onToolApproval }) => {
			decisions.push(await onToolApproval?.(approvalRequest(), neverAborted));
			return successResult();
		});
		client.permissionOutcome = { outcome: "selected", optionId: "allow_always" };
		const sessionUpdate = client.sessionUpdate.bind(client);
		vi.spyOn(client, "sessionUpdate").mockImplementation(async (params) => {
			if (params.update.sessionUpdate === "current_mode_update") {
				await agent.cancel({ sessionId });
			}
			await sessionUpdate(params);
		});

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "cancelled" });

		expect(decisions).toEqual([
			{ approved: false, reason: expect.stringContaining("turn ended") },
		]);
	});

	it("does not ask for a tool call after the cancellation", async () => {
		const session = await startSession();
		const { agent, client, sessionId } = session;
		session.setLegacyPromptHandler(async (_prompt, { onToolApproval }) => {
			await agent.cancel({ sessionId });
			await onToolApproval?.(approvalRequest(), neverAborted);
			return successResult();
		});

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "cancelled" });

		expect(client.permissionCalls).toEqual([]);
		expect(updateKinds(client.updates, sessionId)).not.toContain("tool_call_update");
	});
});

describe("a model list that does not answer during a turn", () => {
	/** The first list fails, so that the session knows only Auto. The later ones never answer. */
	async function startWithSilentModelList(auth: Parameters<typeof startSession>[0] = {}) {
		const listModels = vi.fn<() => Promise<CursorModelDescriptor[]>>();
		listModels.mockRejectedValueOnce(new Error("offline"));
		let answer!: (models: CursorModelDescriptor[]) => void;
		listModels.mockReturnValue(new Promise((resolve) => (answer = resolve)));
		const session = await startSession({ ...auth, listModels });
		return { ...session, listModels, answer };
	}

	it.each(["hello", "/login", "/model"])("does not delay a cancellation of %s", async (text) => {
		let loggedIn = text !== "/login";
		const { agent, sessionId, prompt, listModels, legacyPromptCalls } =
			await startWithSilentModelList({
				auth: {
					status: async () =>
						loggedIn
							? { loggedIn, account: "u@e", raw: "" }
							: { loggedIn: false, raw: "" },
					login: async () => {
						loggedIn = true;
						return { code: 0, stdout: "", stderr: "" };
					},
				},
			});

		const turn = prompt(text);
		await vi.waitFor(() => expect(listModels).toHaveBeenCalledTimes(2));
		await agent.cancel({ sessionId });

		await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
		expect(legacyPromptCalls).toHaveLength(0);
	});

	it("starts the run after a short wait and uses a late list only after the turn", async () => {
		const session = await startWithSilentModelList();
		const { agent, sessionId, answer, legacyPromptCalls } = session;
		const release = deferred();
		session.setLegacyPromptHandler(async () => {
			await release.promise;
			return successResult();
		});

		let turn!: ReturnType<typeof session.prompt>;
		await withoutLongWaits(async () => {
			turn = session.prompt("hello");
			await vi.waitFor(() => expect(legacyPromptCalls).toHaveLength(1));
		});
		answer([{ modelId: "gpt-5.6", name: "GPT-5.6" }]);
		await waitForScheduledUpdates();
		expect(getSessionState(agent, sessionId).modelCatalog).toHaveLength(1);

		release.resolve();
		await expect(turn).resolves.toEqual({ stopReason: "end_turn" });
		await session.prompt("again");
		expect(legacyPromptCalls[1]?.modelCatalog).toHaveLength(2);
	});
});

describe("cancellation of adapter commands", () => {
	it("ends /summarize with its signal and closes the open compaction", async () => {
		const summarizeChat = vi.fn(async ({ signal, onEvent }: SummarizeChatOptions) => {
			await onEvent?.({ type: "summary", status: "running" });
			return await rejectOnAbort(signal);
		});
		const { agent, client, sessionId, prompt } = await startSession(
			{ summarizeChat },
			{},
			{ session: { compaction: {}, notices: {} } },
		);
		await prompt("hello");

		const turn = prompt("/summarize");
		await vi.waitFor(() =>
			expect(updateKinds(client.updates, sessionId)).toContain("compaction_update"),
		);
		await agent.cancel({ sessionId });

		await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
		expect(client.updates[client.updates.length - 1]?.update).toMatchObject({
			sessionUpdate: "compaction_update",
			status: "cancelled",
		});
	});

	it("does not summarize after a cancellation during the login check", async () => {
		const login = deferred();
		const summarizeChat = vi.fn(async () => ({}));
		const { agent, sessionId, prompt } = await startSession({
			authStatusBlocker: login.promise,
			summarizeChat,
		});
		getSessionState(agent, sessionId).backendSessionId = "agent-1";

		const turn = prompt("/compact");
		await agent.cancel({ sessionId });
		login.resolve();

		await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
		expect(summarizeChat).not.toHaveBeenCalled();
	});

	it("ends /login with its signal", async () => {
		const login = vi.fn(
			async (options?: { signal?: AbortSignal }) => await rejectOnAbort(options?.signal),
		);
		const { agent, sessionId, prompt } = await startSession({
			auth: { status: async () => ({ loggedIn: false, raw: "" }), login },
		});

		const turn = prompt("/login");
		await vi.waitFor(() => expect(login).toHaveBeenCalled());
		await agent.cancel({ sessionId });

		await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
	});

	it("answers cancelled when the cancelled turn fails", async () => {
		const login = deferred();
		const { agent, sessionId, prompt } = await startSession({
			auth: {
				status: async () => {
					await login.promise;
					return { loggedIn: false, raw: "" };
				},
			},
		});

		const turn = prompt("first");
		await agent.cancel({ sessionId });
		login.resolve();

		await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
	});
});

describe("/summarize", () => {
	async function summarizeWith(
		summarizeChat: (options: SummarizeChatOptions) => Promise<{
			summary?: string;
			fallback?: boolean;
		}>,
	) {
		const session = await startSession(
			{ summarizeChat },
			{},
			{ session: { compaction: {}, notices: {} } },
		);
		await session.prompt("hello");
		await session.prompt("/summarize");
		return session;
	}

	it("closes the compaction of the client when it fails", async () => {
		const { agent, client, sessionId } = await summarizeWith(async ({ onEvent }) => {
			await onEvent?.({ type: "summary", status: "running" });
			throw new Error("connection lost");
		});

		const compactions = client.updates
			.map(({ update }) => update)
			.filter((update) => update.sessionUpdate === "compaction_update");
		expect(compactions.map(({ status }) => status)).toEqual(["in_progress", "failed"]);
		expect(getSessionState(agent, sessionId).activeCompactionId).toBeUndefined();
		expect(
			client.updates.some(isAgentText("Unable to summarize conversation: connection lost")),
		).toBe(true);
	});

	it("reports one compaction when Cursor repeats that it is running", async () => {
		const { client } = await summarizeWith(async ({ onEvent }) => {
			await onEvent?.({ type: "summary", status: "running" });
			await onEvent?.({ type: "summary", status: "running" });
			await onEvent?.({ type: "summary", status: "completed" });
			return {};
		});

		const statuses = client.updates.flatMap(({ update }) =>
			update.sessionUpdate === "compaction_update" ? [update.status] : [],
		);
		expect(statuses).toEqual(["in_progress", "completed"]);
	});

	it("counts the tokens of the summarization, but not as context", async () => {
		const { agent, client, sessionId } = await summarizeWith(async ({ onEvent }) => {
			await onEvent?.(usage(110));
			return {};
		});

		const { update } = client.updates.find(
			(notification) => notification.update.sessionUpdate === "usage_update",
		)!;
		expect(update).toMatchObject({ used: 0, cumulativeUsage: { totalTokens: 110 } });
		expect(getSessionState(agent, sessionId).contextTokensUsed).toBeUndefined();
	});

	it("does not show the transcript that the SDK returns as a fallback", async () => {
		const { client, sessionId } = await summarizeWith(async () => ({
			summary: "User: hello",
			fallback: true,
		}));

		expect(client.updates.some(isAgentText("Conversation trimmed to free context."))).toBe(
			true,
		);
		expect(await historyLines("/tmp/project", sessionId)).toEqual([
			"user: hello",
			"user: /summarize",
			"assistant: Conversation trimmed to free context.",
		]);
	});
});

describe("approval of a tool call that Auto-review stopped", () => {
	const rejection = { approved: false, reason: "The user rejected this tool call" };

	function toolCallStarted(callId: string): CursorStreamEvent {
		return {
			type: "tool_call",
			subtype: "started",
			call_id: callId,
			tool_call: { shellToolCall: { args: { command: "rm", description: "Clean up" } } },
		};
	}

	/** Runs a turn that reports the call `t1` and then asks for each of the requests in turn. */
	async function askInTurn(session: Session, requests: ToolApprovalRequest[]) {
		const decisions: unknown[] = [];
		session.setLegacyPromptHandler(async (_prompt, { onEvent, onToolApproval }) => {
			await onEvent?.(toolCallStarted("t1"));
			for (const request of requests) {
				decisions.push(await onToolApproval?.(request, neverAborted));
			}
			return successResult();
		});
		const result = await session.prompt("clean up");
		return { decisions, result };
	}

	/** The tool call updates that the client got, without the ones of other kinds. */
	function toolUpdates({ client }: Session) {
		return client.updates
			.map(({ update }) => update)
			.filter(
				(update) =>
					update.sessionUpdate === "tool_call" ||
					update.sessionUpdate === "tool_call_update",
			);
	}

	it("asks for the reported tool call and approves only this one for 'Allow once'", async () => {
		const session = await startSession();
		session.client.permissionOutcome = { outcome: "selected", optionId: "allow_once" };
		session.setLegacyPromptHandler(async (_prompt, { onEvent, onToolApproval }) => {
			await onEvent?.(toolCallStarted("t 1"));
			const request = approvalRequest({ callId: "t 1", reason: "Deletes a file" });
			await expect(onToolApproval?.(request, neverAborted)).resolves.toEqual({
				approved: true,
			});
			await onToolApproval?.(approvalRequest({ callId: "t 1" }), neverAborted);
			return successResult();
		});

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "end_turn" });

		expect(toolUpdates(session)).toMatchObject([
			{ sessionUpdate: "tool_call", toolCallId: "t_1" },
		]);
		expect(session.client.permissionCalls).toHaveLength(2);
		expect(session.client.permissionCalls[0]).toEqual({
			sessionId: session.sessionId,
			options: [
				{ kind: "allow_once", name: "Allow once", optionId: "allow_once" },
				{ kind: "allow_always", name: "Always allow", optionId: "allow_always" },
				{ kind: "reject_once", name: "Reject", optionId: "reject" },
			],
			toolCall: {
				toolCallId: "t_1",
				title: "rm a.txt",
				kind: "execute",
				rawInput: { command: "rm a.txt", description: "Clean up" },
				content: [
					{ type: "content", content: { type: "text", text: "Deletes a file" } },
					{ type: "content", content: { type: "text", text: "Clean up" } },
				],
			},
		});
		expect(session.legacyPromptCalls).toHaveLength(1);
		expect(updateKinds(session.client.updates, session.sessionId)).not.toContain(
			"current_mode_update",
		);
	});

	it("shows the change of a file as a diff", async () => {
		const session = await startSession();
		const path = "/tmp/project/a.txt";

		await askInTurn(session, [
			approvalRequest({
				toolName: "edit",
				args: { path },
				edit: { path, diff: "@@ -1,1 +1,1 @@\n-old\n+new" },
			}),
		]);

		expect(session.client.permissionCalls[0]?.toolCall).toMatchObject({
			title: `Edit ${path}`,
			kind: "edit",
			locations: [{ path }],
			content: [{ type: "diff", path, oldText: "old", newText: "new" }],
		});
	});

	it("keeps the terminal of a shell call that the client knows", async () => {
		const session = await startSession({}, {}, { _meta: { terminal_output: true } });

		await askInTurn(session, [approvalRequest(), approvalRequest({ callId: "sub" })]);

		const [known, ofSubagent] = session.client.permissionCalls;
		expect(known?.toolCall.content).toEqual([
			{ type: "terminal", terminalId: "cursor-shell-t1" },
		]);
		expect(ofSubagent?.toolCall).not.toHaveProperty("content");
	});

	it("creates the terminal of a shell call that is reported after its request", async () => {
		const session = await startSession({}, {}, { _meta: { terminal_output: true } });
		session.setLegacyPromptHandler(async (_prompt, { onEvent, onToolApproval }) => {
			const args = { command: "rm a.txt", workingDirectory: "/tmp/project" };
			await onToolApproval?.(approvalRequest({ args }), neverAborted);
			await onEvent?.(shellToolCall("t1", "started"));
			return successResult();
		});

		await session.prompt("clean up");

		const [announced, , reported] = toolUpdates(session);
		expect(announced).toMatchObject({
			sessionUpdate: "tool_call",
			_meta: { terminal_info: { terminal_id: "cursor-shell-t1", cwd: "/tmp/project" } },
		});
		expect(announced).not.toHaveProperty("content");
		expect(reported).toMatchObject({
			sessionUpdate: "tool_call_update",
			content: [{ type: "terminal", terminalId: "cursor-shell-t1" }],
		});
		expect(reported?._meta).not.toHaveProperty("terminal_info");
	});

	it("shows the directory of a command only when it is not the one of the session", async () => {
		const session = await startSession();
		const inDirectory = (workingDirectory: string) =>
			approvalRequest({ callId: "sub", args: { command: "rm -rf *", workingDirectory } });

		await askInTurn(session, [inDirectory("/etc"), inDirectory("/tmp/project/")]);

		const [elsewhere, inSession] = session.client.permissionCalls;
		expect(elsewhere?.toolCall.content).toEqual([
			{ type: "content", content: { type: "text", text: "Runs in /etc" } },
		]);
		expect(inSession?.toolCall).not.toHaveProperty("content");
	});

	it("changes to Yolo for 'Always allow' and asks no more in the same run", async () => {
		const session = await startSession();
		session.client.permissionOutcome = { outcome: "selected", optionId: "allow_always" };

		const { decisions } = await askInTurn(session, [approvalRequest(), approvalRequest()]);
		await session.prompt("next");

		expect(decisions.slice(0, 2)).toEqual([{ approved: true }, { approved: true }]);
		expect(session.client.permissionCalls).toHaveLength(1);
		expect(session.legacyPromptCalls.map(({ reviewPolicy }) => reviewPolicy)).toEqual([
			"auto-review",
			"run-everything",
		]);
		const updates = session.client.updates.map(({ update }) => update);
		expect(updates).toContainEqual({
			sessionUpdate: "current_mode_update",
			currentModeId: "yolo",
		});
		expect(updates).toContainEqual({
			sessionUpdate: "config_option_update",
			configOptions: expect.arrayContaining([
				expect.objectContaining({ id: "mode", currentValue: "yolo" }),
			]),
		});
		expect(
			await readSessionMeta(sessionFilePath("/tmp/project", session.sessionId)),
		).toMatchObject({ modeId: "yolo" });
	});

	it("approves the call but stays in Auto-review when the change to Yolo fails", async () => {
		const session = await startSession();
		const configDir = process.env.CURSOR_ACP_CONFIG_DIR;
		const requestPermission = vi
			.spyOn(session.client, "requestPermission")
			.mockImplementation(async () => {
				process.env.CURSOR_ACP_CONFIG_DIR = "/dev/null/config";
				return { outcome: { outcome: "selected", optionId: "allow_always" } };
			});

		const { decisions } = await askInTurn(session, [approvalRequest(), approvalRequest()]);
		process.env.CURSOR_ACP_CONFIG_DIR = configDir;
		requestPermission.mockResolvedValue({ outcome: { outcome: "cancelled" } });
		await session.prompt("next");

		expect(decisions.slice(0, 2)).toEqual([{ approved: true }, { approved: true }]);
		expect(session.legacyPromptCalls.map(({ reviewPolicy }) => reviewPolicy)).toEqual([
			"auto-review",
			"auto-review",
		]);
		expect(updateKinds(session.client.updates, session.sessionId)).not.toContain(
			"current_mode_update",
		);
		expect(notices(session.client.updates)).toContainEqual(
			expect.objectContaining({ title: "Mode not changed to Yolo" }),
		);
	});

	it("keeps the mode when the client changes it and the session cannot be saved", async () => {
		const { agent, sessionId } = await startSession();
		process.env.CURSOR_ACP_CONFIG_DIR = "/dev/null/config";

		await expect(agent.setSessionMode({ sessionId, modeId: "yolo" })).rejects.toThrow();

		expect(getSessionState(agent, sessionId).modeId).toBe("auto-review");
	});

	it.each([
		["yolo", "auto-review", 1],
		["auto-review", "plan", 0],
		["yolo", "yolo", 0],
	])("tells the user when a run goes on in Yolo: %s to %s", async (from, to, expected) => {
		const session = await startSession({}, { modeId: from });
		const { agent, sessionId } = session;
		session.setLegacyPromptHandler(async () => {
			await agent.setSessionMode({ sessionId, modeId: to });
			return successResult();
		});

		await session.prompt("go");
		await agent.setSessionMode({ sessionId, modeId: "ask" });

		const titles = notices(session.client.updates).map(({ title }) => title);
		expect(titles.filter((title) => title === "Yolo until the run ends")).toHaveLength(
			expected,
		);
	});

	it.each([
		["the user rejects", { outcome: "selected", optionId: "reject" }],
		["the client cancels the request", { outcome: "cancelled" }],
	] as const)("rejects only this call when %s", async (_name, outcome) => {
		const session = await startSession();
		session.client.permissionOutcome = outcome;

		await expect(askInTurn(session, [approvalRequest(), approvalRequest()])).resolves.toEqual({
			decisions: [rejection, rejection],
			result: { stopReason: "end_turn" },
		});

		expect(session.client.permissionCalls).toHaveLength(2);
		expect(session.legacyPromptCalls).toHaveLength(1);
	});

	it("rejects the call when the client cannot ask", async () => {
		const session = await startSession();
		vi.spyOn(session.client, "requestPermission").mockRejectedValue(new Error("No dialog"));

		await expect(askInTurn(session, [approvalRequest()])).resolves.toEqual({
			decisions: [{ approved: false, reason: expect.stringContaining("No dialog") }],
			result: { stopReason: "end_turn" },
		});
	});

	it("does not ask after the user changed to Yolo while a request was open", async () => {
		const session = await startSession();
		const answer = deferred();
		const requestPermission = vi
			.spyOn(session.client, "requestPermission")
			.mockImplementation(async () => {
				await session.agent.setSessionMode({
					sessionId: session.sessionId,
					modeId: "yolo",
				});
				await answer.promise;
				return { outcome: { outcome: "selected", optionId: "reject" } };
			});
		const decisions: unknown[] = [];
		session.setLegacyPromptHandler(async (_prompt, { onToolApproval }) => {
			const open = onToolApproval?.(approvalRequest(), neverAborted);
			await vi.waitFor(() =>
				expect(getSessionState(session.agent, session.sessionId).modeId).toBe("yolo"),
			);
			decisions.push(await onToolApproval?.(approvalRequest(), neverAborted));
			answer.resolve();
			decisions.push(await open);
			return successResult();
		});

		await session.prompt("clean up");

		expect(decisions).toEqual([{ approved: true }, rejection]);
		expect(requestPermission).toHaveBeenCalledOnce();
	});

	it("keeps parallel requests apart", async () => {
		const session = await startSession();
		vi.spyOn(session.client, "requestPermission").mockImplementation(async ({ toolCall }) => ({
			outcome: {
				outcome: "selected",
				optionId: toolCall.toolCallId === "t1" ? "reject" : "allow_once",
			},
		}));
		let decisions: unknown;
		session.setLegacyPromptHandler(async (_prompt, { onToolApproval }) => {
			decisions = await Promise.all(
				["t1", "t2"].map(
					async (callId) =>
						await onToolApproval?.(approvalRequest({ callId }), neverAborted),
				),
			);
			return successResult();
		});

		await session.prompt("clean up");

		expect(decisions).toEqual([rejection, { approved: true }]);
	});

	it("withdraws an open request when the turn is cancelled", async () => {
		const session = await startSession();
		let decision: unknown;
		vi.spyOn(session.client, "requestPermission").mockImplementation(
			async (_params, signal) => {
				const aborted = rejectOnAbort(signal);
				await session.agent.cancel({ sessionId: session.sessionId });
				return await aborted;
			},
		);
		session.setLegacyPromptHandler(async (_prompt, { onToolApproval }) => {
			decision = await onToolApproval?.(approvalRequest(), neverAborted);
			return successResult();
		});

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "cancelled" });
		expect(decision).toEqual({
			approved: false,
			reason: expect.stringContaining("turn ended"),
		});
	});

	it("shows the call of a subagent, which has no events, and ends it", async () => {
		const session = await startSession();
		vi.spyOn(session.client, "requestPermission").mockImplementation(async ({ toolCall }) => ({
			outcome: {
				outcome: "selected",
				optionId: toolCall.toolCallId === "sub-1" ? "allow_once" : "reject",
			},
		}));

		await askInTurn(session, [
			approvalRequest({ callId: "sub-1" }),
			approvalRequest({ callId: undefined }),
		]);

		const [, ...ofSubagents] = toolUpdates(session);
		expect(ofSubagents).toMatchObject([
			{
				sessionUpdate: "tool_call",
				toolCallId: "sub-1",
				status: "pending",
				title: "rm a.txt",
			},
			{ sessionUpdate: "tool_call_update", toolCallId: "sub-1", status: "completed" },
			{ sessionUpdate: "tool_call", toolCallId: expect.any(String), status: "pending" },
			{
				sessionUpdate: "tool_call_update",
				toolCallId: ofSubagents[2]?.toolCallId,
				status: "failed",
				content: [{ content: { text: rejection.reason } }],
			},
		]);
	});

	it.each(["yolo", "plan", "ask"])("does not ask in %s mode", async (modeId) => {
		const session = await startSession({}, { modeId });

		await expect(askInTurn(session, [approvalRequest()])).resolves.toMatchObject({
			decisions: [undefined],
		});

		expect(session.client.permissionCalls).toHaveLength(0);
	});

	it("shows a refused call as failed and does nothing else", async () => {
		const session = await startSession();
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(rejectedToolCall("t1"));
			return successResult();
		});

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "end_turn" });

		expect(toolUpdates(session)).toMatchObject([
			{ toolCallId: "t1", status: "failed", rawOutput: "blocked" },
		]);
		expect(session.client.permissionCalls).toHaveLength(0);
		expect(session.legacyPromptCalls).toHaveLength(1);
		expect(notices(session.client.updates)).toEqual([]);
	});

	it("reports the error of a run that had a refused call", async () => {
		const session = await startSession();
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(rejectedToolCall("t1"));
			return failedResult("something_else");
		});

		await expect(session.prompt("clean up")).rejects.toMatchObject({
			data: { kind: "unknown", code: "something_else" },
		});
	});
});

describe("messages added to a running turn", () => {
	it("saves the message that started the turn first", async () => {
		const login = deferred();
		const session = await startSession({ authStatusBlocker: login.promise });

		const turn = session.prompt("first");
		await expect(session.steer("second")).resolves.toEqual({ outcome: "injected" });
		login.resolve();
		await turn;

		expect(await historyLines("/tmp/project", session.sessionId)).toEqual([
			"user: first",
			"user: second",
		]);
	});

	it("tells the user when the turn fails before Cursor gets the message", async () => {
		const session = await startSession();
		const steered = deferred();
		session.setLegacyPromptHandler(async () => {
			await steered.promise;
			return failedResult("pro_user_usage_limit");
		});

		const turn = session.prompt("first");
		await session.steer("second");
		steered.resolve();

		await expect(turn).rejects.toMatchObject({ data: { kind: "usage_limit" } });
		expect(session.legacyPromptCalls).toHaveLength(1);
		expect(notices(session.client.updates)).toMatchObject([
			{ title: "Cursor usage limit reached" },
			{ title: "Added message not sent" },
		]);
	});

	it("reports the tools of the earlier runs when a later run fails", async () => {
		const session = await startSession();
		const steered = deferred();
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			if (session.legacyPromptCalls.length > 1) {
				return failedResult("pro_user_usage_limit");
			}
			await onEvent?.(shellToolCall("t1", "completed"));
			await steered.promise;
			return successResult();
		});

		const turn = session.prompt("first");
		await session.steer("second");
		steered.resolve();

		await expect(turn).rejects.toThrow(/Tool calls and edits made before the error were kept/);
	});
});

describe("the order of messages sent during a turn", () => {
	/** Each run blocks until `release`; `log` has the runs and the steered messages in order. */
	async function startBlockedRuns() {
		const session = await startSession();
		const log: string[] = [];
		const runs: Array<() => void> = [];
		session.setSteerHandler(async (text) => {
			log.push(`steer: ${text}`);
			return "complete_delivered";
		});
		session.setLegacyPromptHandler(async (text) => {
			const { promise, resolve } = deferred();
			log.push(`run: ${text}`);
			runs.push(resolve);
			await promise;
			return successResult();
		});
		const release = async (index: number) => {
			await vi.waitFor(() => expect(runs.length).toBeGreaterThan(index));
			runs[index]!();
		};
		return { ...session, log, release };
	}

	it("keeps messages that were queued behind a cancelled turn in order", async () => {
		const { agent, sessionId, prompt, log, release } = await startBlockedRuns();
		const first = prompt("M1");
		await vi.waitFor(() => expect(log).toHaveLength(1));
		await agent.cancel({ sessionId });
		const queued = [prompt("M2"), prompt("M3")];
		await release(0);
		await expect(first).resolves.toEqual({ stopReason: "cancelled" });
		await vi.waitFor(() => expect(log).toHaveLength(2));
		queued.push(prompt("M4"));
		await release(1);
		await release(2);

		await expect(Promise.all(queued)).resolves.toEqual(
			queued.map(() => ({ stopReason: "end_turn" })),
		);
		expect(log).toEqual(["run: M1", "run: M2", "run: M3\n\nM4"]);
		expect(await historyLines("/tmp/project", sessionId)).toEqual([
			"user: M1",
			"user: M2",
			"user: M3",
			"user: M4",
		]);
	});

	it("keeps a text message behind an image message that waits for its run", async () => {
		const { agent, sessionId, prompt, log, release } = await startBlockedRuns();
		const first = prompt("M1");
		await vi.waitFor(() => expect(log).toHaveLength(1));
		const image = agent.prompt({
			sessionId,
			prompt: [
				{ type: "text", text: "M2" },
				{ type: "image", data: "aGk=", mimeType: "image/png" },
			],
		});
		const text = prompt("M3");
		await release(0);
		await release(1);

		await Promise.all([first, image, text]);
		expect(log).toEqual(["run: M1", expect.stringMatching(/^run: M2[^]*M3$/)]);
	});

	it("cancels a queued message that has joined the next turn", async () => {
		const { agent, sessionId, prompt, log, release } = await startBlockedRuns();
		const first = prompt("M1");
		await vi.waitFor(() => expect(log).toHaveLength(1));
		await agent.cancel({ sessionId });
		const queued = [prompt("M2"), prompt("M3")];
		await release(0);
		await first;
		await vi.waitFor(() => expect(log).toHaveLength(2));
		await agent.cancel({ sessionId });
		await release(1);

		await expect(Promise.all(queued)).resolves.toEqual([
			{ stopReason: "cancelled" },
			{ stopReason: "cancelled" },
		]);
		expect(log).toHaveLength(2);
	});

	describe("while the client has not taken the notice of a queued message", () => {
		/** M1 is cancelled but not ended, and M2 is queued. */
		async function startWithSlowNotice() {
			const session = await startBlockedRuns();
			const { agent, client, sessionId, prompt, log } = session;
			const noticeTaken = deferred();
			const first = prompt("M1");
			await vi.waitFor(() => expect(log).toHaveLength(1));
			await agent.cancel({ sessionId });
			client.sessionUpdate = async ({ update }) => {
				if (update.sessionUpdate === "notice") {
					await noticeTaken.promise;
				}
			};
			return { ...session, noticeTaken, first, second: prompt("M2") };
		}

		it.each(["cancel", "closeSession", "deleteSession"] as const)(
			"does not run the message after %s",
			async (request) => {
				const { agent, sessionId, log, release, noticeTaken, first, second } =
					await startWithSlowNotice();
				const requested = agent[request]({ sessionId });
				await release(0);
				await Promise.all([first, requested]);
				noticeTaken.resolve();

				await expect(second).resolves.toEqual({ stopReason: "cancelled" });
				expect(log).toEqual(["run: M1"]);
			},
		);

		it("adds the message to a turn that has started meanwhile", async () => {
			const { prompt, log, release, noticeTaken, first, second } =
				await startWithSlowNotice();
			await release(0);
			await first;
			const third = prompt("M3");
			await vi.waitFor(() => expect(log).toHaveLength(2));
			noticeTaken.resolve();
			await vi.waitFor(() => expect(log).toHaveLength(3));
			await release(1);

			await Promise.all([second, third]);
			expect(log).toEqual(["run: M1", "run: M3", "steer: M2"]);
		});
	});
});

describe("events of a run", () => {
	it("reports the tokens of each attempt once, before the response", async () => {
		const session = await startSession(
			{ promptRetryDelaysMs: [0] },
			{},
			{ session: { tokenUsage: {} } },
		);
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.({ ...usage(110), context_tokens: 110, model: "gpt-5.2" });
			return session.legacyPromptCalls.length === 1
				? failedResult("unavailable")
				: successResult();
		});

		const response = await session.prompt("hi");

		expect(response).toEqual({ stopReason: "end_turn" });
		const updates = session.client.updates.map(({ update }) => update);
		const attempt = { totalTokens: 110, inputTokens: 100, outputTokens: 10 };
		expect(updates.filter((update) => update.sessionUpdate === "token_usage")).toMatchObject([
			{ usage: attempt, model: "gpt-5.2" },
			{ usage: attempt, model: "gpt-5.2" },
		]);
		expect(updates.filter((update) => update.sessionUpdate === "usage_update")).toMatchObject([
			{ size: 0, cumulativeUsage: attempt },
			{
				size: 0,
				cumulativeUsage: { totalTokens: 220, inputTokens: 200, outputTokens: 20 },
			},
		]);
	});

	it("sends no token_usage to a client that did not ask for it, nor on a replay", async () => {
		const { agent, client, sessionId, prompt, setLegacyPromptHandler } = await startSession();
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(usage(110));
			return successResult();
		});
		await prompt("hi");
		expect(updateKinds(client.updates, sessionId)).toContain("usage_update");
		expect(updateKinds(client.updates, sessionId)).not.toContain("token_usage");

		await agent.initialize(
			initRequest({ clientCapabilities: { session: { tokenUsage: {} } } }),
		);
		client.updates.length = 0;
		await agent.loadSession({ sessionId, cwd: "/tmp/project", mcpServers: [] });
		await waitForScheduledUpdates();
		expect(updateKinds(client.updates, sessionId)).toContain("user_message_chunk");
		expect(updateKinds(client.updates, sessionId)).not.toContain("token_usage");
	});

	it("sends updates from before the turn before its reply", async () => {
		const { client, prompt } = await startSession();

		await prompt("/help");

		expect(client.updates.map(({ update }) => update.sessionUpdate)).toEqual([
			"available_commands_update",
			"agent_message_chunk",
		]);
	});

	it("keeps the reply step when only the arguments of a tool call change", async () => {
		const { client, prompt, setLegacyPromptHandler } = await startSession();
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(shellToolCall("t1", "started"));
			await onEvent?.(assistantText("Meanwhile"));
			await onEvent?.({ ...shellToolCall("t1", "started"), subtype: "updated" });
			await onEvent?.(assistantText(" more"));
			return successResult();
		});

		await prompt("list");

		const ids = chunkMessageIds(client.updates).map(([, , id]) => id);
		expect(ids).toHaveLength(2);
		expect(ids[1]).toBe(ids[0]);
	});

	it("shows an SDK warning and still resends the history with a retry", async () => {
		const { agent, client, sessionId, prompt, legacyPromptCalls, setLegacyPromptHandler } =
			await startSession({ promptRetryDelaysMs: [0] });
		getSessionState(agent, sessionId).historyPromptPrefix = "Earlier. ";
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.({ type: "warning", text: "Out of disk space" });
			return legacyPromptCalls.length === 1 ? failedResult("unavailable") : successResult();
		});

		await prompt("hi");

		expect(notices(client.updates)).toContainEqual({
			sessionUpdate: "notice",
			severity: "warning",
			title: "Cursor warning",
			description: "Out of disk space",
		});
		expect(legacyPromptCalls.map(({ promptText }) => promptText)).toEqual([
			"Earlier. hi",
			"Earlier. hi",
		]);
	});

	it.each([
		["shows a subagent reply in the tool call", undefined, "tool_call_update"],
		["shows a subagent reply only as a subagent message", {}, "session_message"],
	] as const)("%s", async (_name, subagents, kind) => {
		const { client, prompt, setLegacyPromptHandler } = await startSession(
			{},
			{},
			subagents ? { subagents } : {},
		);
		const task = (subtype: string, result?: unknown): CursorStreamEvent => ({
			type: "tool_call",
			subtype,
			call_id: "task-1",
			tool_call: { taskToolCall: { args: { description: "Explore" }, result } },
		});
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(task("started"));
			await onEvent?.(
				task("completed", {
					success: {
						agentId: "child",
						conversationSteps: [{ assistantMessage: { text: "Answer 42" } }],
					},
				}),
			);
			return successResult();
		});

		await prompt("delegate");

		const withReply = client.updates.flatMap(({ update }) =>
			"content" in update && JSON.stringify(update.content).includes("Answer 42")
				? [update.sessionUpdate]
				: [],
		);
		expect(withReply).toEqual([kind]);
	});
});

it("saves nothing for a prompt that needs a login first", async () => {
	const { sessionId, prompt } = await startSession({
		auth: { status: async () => ({ loggedIn: false, raw: "" }) },
	});

	await expect(prompt("first")).rejects.toMatchObject({ code: -32000 });
	expect(await findSessionFile(sessionId, "/tmp/project")).toBeNull();
});
