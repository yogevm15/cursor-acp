import { describe, expect, it, vi } from "vitest";
import type { CursorStreamEvent, SummarizeChatOptions } from "../cursor-runner.js";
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

	it("starts no unrestricted run after a cancellation during the change to Yolo", async () => {
		const session = await startSession();
		const { agent, client, sessionId, legacyPromptCalls } = session;
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(rejectedToolCall("t1"));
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

		expect(legacyPromptCalls).toHaveLength(1);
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
	/** The first run has a rejected tool call; the later ones succeed. */
	async function startWithRejection(
		outcome: Session["client"]["permissionOutcome"],
		modeId?: string,
	) {
		const session = await startSession({}, { modeId });
		session.client.permissionOutcome = outcome;
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			if (session.legacyPromptCalls.length === 1) {
				await onEvent?.(rejectedToolCall("t1"));
			}
			return successResult();
		});
		return session;
	}

	function policies({ legacyPromptCalls }: Session) {
		return legacyPromptCalls.map(({ reviewPolicy }) => reviewPolicy);
	}

	it("runs once without Auto-review for 'Allow once'", async () => {
		const session = await startWithRejection({ outcome: "selected", optionId: "allow_once" });

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "end_turn" });
		await session.prompt("next");

		expect(session.client.permissionCalls[0]?.toolCall).toMatchObject({
			toolCallId: "t1",
			title: "rm a.txt",
		});
		expect(policies(session)).toEqual(["auto-review", "run-everything", "auto-review"]);
		expect(updateKinds(session.client.updates, session.sessionId)).not.toContain(
			"current_mode_update",
		);
	});

	it("changes to Yolo for 'Always allow' and reports and saves it", async () => {
		const session = await startWithRejection({
			outcome: "selected",
			optionId: "allow_always",
		});

		await session.prompt("clean up");
		await session.prompt("next");

		expect(policies(session)).toEqual(["auto-review", "run-everything", "run-everything"]);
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

	it.each([
		["the user rejects", { outcome: "selected", optionId: "reject" }],
		["the client cancels the request", { outcome: "cancelled" }],
	] as const)("does not run again when %s", async (_name, outcome) => {
		const session = await startWithRejection(outcome);

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "end_turn" });

		expect(session.client.permissionCalls).toHaveLength(1);
		expect(policies(session)).toEqual(["auto-review"]);
	});

	it("does not ask in Yolo mode", async () => {
		const session = await startWithRejection(undefined, "yolo");

		await session.prompt("clean up");

		expect(session.client.permissionCalls).toHaveLength(0);
		expect(policies(session)).toEqual(["run-everything"]);
	});

	it("reports a real Cursor error of the same run instead of asking", async () => {
		const session = await startSession();
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(rejectedToolCall("t1"));
			return failedResult("pro_user_usage_limit");
		});

		await expect(session.prompt("clean up")).rejects.toMatchObject({
			data: { kind: "usage_limit" },
		});
		expect(session.client.permissionCalls).toHaveLength(0);
	});

	it("asks when the run ended with an error without a known cause", async () => {
		const session = await startSession();
		session.client.permissionOutcome = { outcome: "cancelled" };
		session.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(rejectedToolCall("t1"));
			return failedResult("something_else");
		});

		await expect(session.prompt("clean up")).resolves.toEqual({ stopReason: "end_turn" });
		expect(session.client.permissionCalls).toHaveLength(1);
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
