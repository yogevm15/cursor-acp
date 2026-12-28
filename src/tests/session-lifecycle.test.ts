import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs";
import type { ClientCapabilities } from "@agentclientprotocol/sdk/unstable";
import {
	findSessionFile,
	listSessions,
	readSessionMeta,
	recordAssistantMessage,
	recordSessionMeta,
	recordUserMessage,
	sessionFilePath,
} from "../session-storage.js";
import {
	assistantText,
	createAgentTestHarness,
	historyLines,
	notices,
	startSession,
	successResult,
	updateKinds,
	useTempConfigDir,
	waitForScheduledUpdates,
} from "./agent-test-harness.js";
import { getSessionState, initRequest, newSessionRequest } from "./test-support.js";

useTempConfigDir();

const clientCapabilities: ClientCapabilities = { session: { notices: {} } };

async function seedSession(cwd = "/tmp/project-a", backendSessionId = "agent-1") {
	await recordSessionMeta(cwd, "saved", { backendSessionId, modeId: "plan", title: "My title" });
	await recordUserMessage(cwd, "saved", "one");
	await recordAssistantMessage(cwd, "saved", "reply to one", "reply-1");
}

/** An adapter process that has just started. */
async function startAdapter(options: Parameters<typeof createAgentTestHarness>[0] = {}) {
	const harness = createAgentTestHarness(options);
	await harness.agent.initialize(initRequest({ clientCapabilities }));
	return harness;
}

function replayedTexts({ client }: ReturnType<typeof createAgentTestHarness>): string[] {
	return client.updates.flatMap(({ update }) =>
		(update.sessionUpdate === "user_message_chunk" ||
			update.sessionUpdate === "agent_message_chunk") &&
		update.content.type === "text"
			? [update.content.text]
			: [],
	);
}

describe("opening a saved session with another cwd", () => {
	it.each(["loadSession", "resumeSession"] as const)(
		"keeps one history, the settings, and the Cursor agent with %s",
		async (method) => {
			await seedSession();
			const forkChat = vi.fn(async () => "agent-copy");
			const first = await startAdapter({ forkChat });

			const opened = await first.agent[method]({ sessionId: "saved", cwd: "/tmp/project-b" });
			expect(opened.modes?.currentModeId).toBe("plan");
			expect(forkChat).toHaveBeenCalledWith({
				backendSessionId: "agent-1",
				sourceWorkspace: "/tmp/project-a",
				workspace: "/tmp/project-b",
			});
			first.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.(assistantText("reply to two"));
				return successResult();
			});
			await first.agent.prompt({
				sessionId: "saved",
				prompt: [{ type: "text", text: "two" }],
			});
			expect(first.legacyPromptCalls[0]).toMatchObject({
				promptText: "two",
				backendSessionId: "agent-copy",
			});

			const second = await startAdapter({ forkChat });
			await second.agent.loadSession({ sessionId: "saved", cwd: "/tmp/project-b" });
			expect(replayedTexts(second)).toEqual(["one", "reply to one", "two", "reply to two"]);
			expect(forkChat).toHaveBeenCalledOnce();
			expect(getSessionState(second.agent, "saved")).toMatchObject({
				backendSessionId: "agent-copy",
				title: "My title",
				costChatIds: new Set(["agent-1", "agent-copy"]),
			});

			const { sessions } = await second.agent.listSessions({});
			expect(sessions.map(({ sessionId, cwd }) => ({ sessionId, cwd }))).toEqual([
				{ sessionId: "saved", cwd: "/tmp/project-b" },
			]);
			await second.agent.deleteSession({ sessionId: "saved" });
			expect(await listSessions()).toEqual([]);
		},
	);

	it("sends the visible history instead when the agent is not copied", async () => {
		await seedSession();
		const createChat = async () => "pending-1";
		const first = await startAdapter({ createChat });
		await first.agent.loadSession({ sessionId: "saved", cwd: "/tmp/project-b" });
		await waitForScheduledUpdates();
		expect(notices(first.client.updates)).toMatchObject([
			{ title: "Cursor context not copied" },
		]);

		// The agent of the first workspace must not come back with the next start.
		const second = await startAdapter({ createChat });
		await second.agent.resumeSession({ sessionId: "saved", cwd: "/tmp/project-b" });
		await second.agent.prompt({ sessionId: "saved", prompt: [{ type: "text", text: "two" }] });
		expect(second.legacyPromptCalls[0]).toMatchObject({
			promptText: expect.stringContaining("reply to one"),
			backendSessionId: "pending-1",
		});
	});

	it("treats a trailing slash as the same directory and leaves the file unchanged", async () => {
		await seedSession();
		const filePath = sessionFilePath("/tmp/project-a", "saved");
		const before = fs.readFileSync(filePath, "utf8");
		const forkChat = vi.fn(async () => "agent-copy");
		const { agent } = await startAdapter({ forkChat });

		await agent.loadSession({ sessionId: "saved", cwd: "/tmp/project-a/" });

		expect(getSessionState(agent, "saved")).toMatchObject({
			cwd: "/tmp/project-a",
			backendSessionId: "agent-1",
		});
		expect(forkChat).not.toHaveBeenCalled();
		expect(fs.readFileSync(filePath, "utf8")).toBe(before);
		expect((await agent.listSessions({ cwd: "/tmp/project-a/" })).sessions).toHaveLength(1);
	});

	it("ends the running turn first, so its reply moves with the session", async () => {
		const { agent, client, sessionId, prompt, setLegacyPromptHandler, cancelRun } =
			await startSession({ forkChat: async () => "agent-copy" });
		const cancelled = new Promise<void>((resolve) => cancelRun.mockImplementation(resolve));
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(assistantText("half"));
			await cancelled;
			return successResult();
		});
		const turn = prompt("one");
		await vi.waitFor(() =>
			expect(updateKinds(client.updates, sessionId)).toContain("agent_message_chunk"),
		);

		await agent.loadSession({ sessionId, cwd: "/tmp/project-b" });

		await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
		expect(await historyLines("/tmp/project-b", sessionId)).toEqual([
			"user: one",
			"assistant: half",
		]);
		expect(await listSessions("/tmp/project")).toEqual([]);
	});
});

describe("opening a session without a usable saved state", () => {
	it.each(["loadSession", "resumeSession"] as const)(
		"tells the client after the response that %s found nothing",
		async (method) => {
			const { agent, client } = await startAdapter();

			await agent[method]({ sessionId: "gone", cwd: "/tmp/project" });
			expect(client.updates).toEqual([]);
			await waitForScheduledUpdates();

			expect(updateKinds(client.updates, "gone")).toEqual([
				"available_commands_update",
				"notice",
			]);
			expect(notices(client.updates)).toMatchObject([{ title: "Saved session not found" }]);
		},
	);

	it.each(["loadSession", "resumeSession"] as const)(
		"rejects an ID that cannot be a file name in %s",
		async (method) => {
			const { agent } = await startAdapter();
			for (const sessionId of ["a/../b", "..", ""]) {
				await expect(agent[method]({ sessionId, cwd: "/tmp" })).rejects.toMatchObject({
					code: -32602,
				});
			}
		},
	);

	it("does not take an inherited property for a session", async () => {
		const { agent } = await startAdapter();

		await expect(agent.sessionStatus({ sessionId: "constructor" })).rejects.toMatchObject({
			code: -32002,
		});
		await expect(
			agent.prompt({ sessionId: "constructor", prompt: [{ type: "text", text: "hi" }] }),
		).rejects.toMatchObject({ code: -32602 });
	});

	it("sends the history again after a restart when no Cursor agent has it", async () => {
		await seedSession();
		const first = await startAdapter();
		const fork = await first.agent.unstable_forkSession({
			sessionId: "saved",
			cwd: "/tmp/project-a",
		});

		const second = await startAdapter();
		await second.agent.loadSession({ sessionId: fork.sessionId, cwd: "/tmp/project-a" });
		await waitForScheduledUpdates();
		await second.agent.prompt({
			sessionId: fork.sessionId,
			prompt: [{ type: "text", text: "what is it" }],
		});

		expect(notices(second.client.updates)).toMatchObject([
			{ title: "Cursor context not copied" },
		]);
		expect(second.legacyPromptCalls[0]?.promptText).toContain("User:\none");
		expect(second.legacyPromptCalls[0]?.promptText).toMatch(/what is it$/);
	});

	it("sends the history of a session whose only Cursor agent is still pending", async () => {
		await seedSession("/tmp/project-a", "pending-1");
		const { agent, legacyPromptCalls } = await startAdapter();

		await agent.resumeSession({ sessionId: "saved", cwd: "/tmp/project-a" });
		await agent.prompt({ sessionId: "saved", prompt: [{ type: "text", text: "next" }] });

		expect(legacyPromptCalls[0]).toMatchObject({
			promptText: expect.stringContaining("reply to one"),
			backendSessionId: "pending-1",
		});
	});
});

describe("session/fork", () => {
	it("sends nothing for the new session before the response", async () => {
		await seedSession();
		const { agent, client } = await startAdapter();
		// Lets the timers run that could send queued updates during the file access of a fork.
		const appendFile = vi.spyOn(fs.promises, "appendFile").mockImplementation(async () => {
			await waitForScheduledUpdates();
		});

		try {
			const { sessionId } = await agent.unstable_forkSession({
				sessionId: "saved",
				cwd: "/tmp/project-a",
			});
			expect(appendFile).toHaveBeenCalled();
			expect(updateKinds(client.updates, sessionId)).toEqual([]);
			await waitForScheduledUpdates();
			expect(updateKinds(client.updates, sessionId)).toContain("available_commands_update");
		} finally {
			appendFile.mockRestore();
		}
	});

	it("rejects a cursor, because the adapter announces none", async () => {
		await seedSession();
		const { agent } = await startAdapter();

		await expect(
			agent.unstable_forkSession({ sessionId: "saved", cwd: "/tmp", cursorId: "c1" }),
		).rejects.toMatchObject({ code: -32602 });
	});

	it("applies configOptions on top of the settings of the source", async () => {
		await seedSession();
		const { agent } = await startAdapter();

		const fork = await agent.unstable_forkSession({
			sessionId: "saved",
			cwd: "/tmp/project-a",
			configOptions: [{ configId: "mode", value: "ask" }],
		});

		expect(fork.modes?.currentModeId).toBe("ask");
		expect(
			await readSessionMeta(sessionFilePath("/tmp/project-a", fork.sessionId)),
		).toMatchObject({ modeId: "ask" });
	});

	it("rejects duplicate configOptions before it copies anything", async () => {
		await seedSession();
		const forkChat = vi.fn(async () => "agent-copy");
		const { agent } = await startAdapter({ forkChat });

		await expect(
			agent.unstable_forkSession({
				sessionId: "saved",
				cwd: "/tmp/project-a",
				configOptions: [
					{ configId: "mode", value: "plan" },
					{ configId: "mode", value: "ask" },
				],
			}),
		).rejects.toMatchObject({ code: -32602 });
		expect(forkChat).not.toHaveBeenCalled();
		expect(await listSessions()).toHaveLength(1);
	});
});

describe("session/delete", () => {
	it("does not create the file again when the run ends after the deletion", async () => {
		const { agent, sessionId, prompt, setLegacyPromptHandler, legacyPromptCalls } =
			await startSession();
		let finish!: () => void;
		const finished = new Promise<void>((resolve) => {
			finish = resolve;
		});
		setLegacyPromptHandler(async (_prompt, { onEvent }) => {
			await onEvent?.(assistantText("late reply"));
			await finished;
			await onEvent?.({ type: "system", subtype: "init", session_id: "agent-late" });
			return successResult();
		});
		const turn = prompt("one");
		await vi.waitFor(() => expect(legacyPromptCalls).toHaveLength(1));

		// Do not wait the full time that the session gives a cancelled run.
		const { setTimeout } = globalThis;
		const timers = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementation(((run: () => void) => setTimeout(run, 0)) as typeof setTimeout);
		await agent.deleteSession({ sessionId });
		timers.mockRestore();
		expect(await findSessionFile(sessionId, "/tmp/project")).toBeNull();

		finish();
		await turn;
		expect(await findSessionFile(sessionId, "/tmp/project")).toBeNull();
	});
});

describe("session/list", () => {
	it("returns pages of 50 sessions", async () => {
		await Promise.all(
			Array.from({ length: 51 }, async (_, index) => {
				await recordUserMessage("/tmp/project", `session-${index}`, "hello");
			}),
		);
		const { agent } = await startAdapter();

		const first = await agent.listSessions({ cwd: "/tmp/project" });
		const second = await agent.listSessions({ cwd: "/tmp/project", cursor: first.nextCursor });

		expect(first.sessions).toHaveLength(50);
		expect(second.sessions).toHaveLength(1);
		expect(second.nextCursor).toBeUndefined();
		const ids = [...first.sessions, ...second.sessions].map(({ sessionId }) => sessionId);
		expect(new Set(ids).size).toBe(51);
	});

	it("starts at the first page for a cursor that it cannot read", async () => {
		await recordUserMessage("/tmp/project", "session-1", "hello");
		const { agent } = await startAdapter();

		const { sessions } = await agent.listSessions({ cursor: "not a cursor" });

		expect(sessions).toHaveLength(1);
	});
});

describe("mode and model changes", () => {
	it.each([
		[
			"session/set_mode",
			async ({ agent, sessionId }: Awaited<ReturnType<typeof startSession>>) =>
				await agent.setSessionMode({ sessionId, modeId: "plan" }),
		],
		[
			"the mode config option",
			async ({ agent, sessionId }: Awaited<ReturnType<typeof startSession>>) =>
				await agent.setSessionConfigOption({ sessionId, configId: "mode", value: "plan" }),
		],
	] as const)("reports a change with %s as mode and as config option", async (_name, change) => {
		const session = await startSession();
		await waitForScheduledUpdates();
		session.client.updates.length = 0;

		await change(session);

		expect(session.client.updates.map(({ update }) => update)).toEqual([
			{ sessionUpdate: "current_mode_update", currentModeId: "plan" },
			{
				sessionUpdate: "config_option_update",
				configOptions: expect.arrayContaining([
					expect.objectContaining({ id: "mode", currentValue: "plan" }),
				]),
			},
		]);
	});

	it("sets the model with the session/set_model extension method", async () => {
		const { agent, sessionId } = await startSession();

		await expect(
			agent.extMethod("session/set_model", { sessionId, modelId: "gpt-5.2" }),
		).resolves.toEqual({});

		expect(getSessionState(agent, sessionId).modelId).toBe("gpt-5.2");
		await expect(agent.extMethod("session/unknown", { sessionId })).rejects.toMatchObject({
			code: -32601,
		});
	});
});

describe("login", () => {
	function createAuth(loggedIn: boolean) {
		const status = () =>
			loggedIn
				? { loggedIn: true as const, account: "u@e", raw: "" }
				: { loggedIn: false as const, raw: "" };
		return {
			status: async () => status(),
			login: async () => {
				loggedIn = true;
				return { code: 0, stdout: "", stderr: "" };
			},
			logout: async () => {
				loggedIn = false;
				return { code: 0, stdout: "", stderr: "" };
			},
			ensureLoggedIn: async () => {
				loggedIn = true;
				return status();
			},
		};
	}

	it("rejects an unsupported auth method", async () => {
		const { agent } = await startAdapter();

		await expect(agent.authenticate({ methodId: "other" })).rejects.toMatchObject({
			code: -32602,
		});
	});

	it("asks for a login when the login did not succeed", async () => {
		const loggedOut = async () => ({ loggedIn: false as const, raw: "" });
		const credentialsChanged = vi.fn();
		const { agent } = await startAdapter({
			auth: { status: loggedOut, ensureLoggedIn: loggedOut },
			credentialsChanged,
		});

		await expect(agent.authenticate({ methodId: "cursor_login" })).rejects.toMatchObject({
			code: -32000,
		});
		expect(credentialsChanged).not.toHaveBeenCalled();
	});

	it("tells the runner about each login and logout", async () => {
		const credentialsChanged = vi.fn();
		const { agent, prompt } = await startSession({
			auth: createAuth(false),
			credentialsChanged,
		});

		await agent.authenticate({ methodId: "cursor_login" });
		expect(credentialsChanged).toHaveBeenCalledTimes(1);
		await agent.authenticate({ methodId: "cursor_login" });
		expect(credentialsChanged).toHaveBeenCalledTimes(1);
		await agent.logout();
		expect(credentialsChanged).toHaveBeenCalledTimes(2);
		await prompt("/login");
		expect(credentialsChanged).toHaveBeenCalledTimes(3);
		await prompt("/logout");
		expect(credentialsChanged).toHaveBeenCalledTimes(4);
	});

	it("runs the prompt when the login cannot be checked", async () => {
		const status = vi.fn(async () => {
			throw new Error("offline");
		});
		const { agent, prompt, legacyPromptCalls } = await startSession({ auth: { status } });

		await expect(prompt("one")).resolves.toEqual({ stopReason: "end_turn" });
		await prompt("two");

		expect(legacyPromptCalls).toHaveLength(2);
		expect(status).toHaveBeenCalledTimes(2);
		await expect(agent.authStatus()).resolves.toEqual({ state: "unknown" });
	});
});

describe("session cost", () => {
	it("goes on when Cursor cannot report the cost of an earlier agent", async () => {
		await recordSessionMeta("/tmp/project", "saved", { backendSessionId: "agent-old" });
		await recordSessionMeta("/tmp/project", "saved", { backendSessionId: "agent-new" });
		await recordUserMessage("/tmp/project", "saved", "hello");
		let newCost: { chargedCents: number; rawCostCents: number } | undefined = {
			chargedCents: 25,
			rawCostCents: 50,
		};
		const { agent, client } = await startAdapter({
			getChatCost: async (chatId) => {
				if (chatId === "agent-old") {
					throw new Error("usage failed");
				}
				return newCost;
			},
		});

		await agent.resumeSession({ sessionId: "saved", cwd: "/tmp/project" });
		const session = getSessionState(agent, "saved");
		await session.costRefresh;
		await waitForScheduledUpdates();
		expect(client.updates.map(({ update }) => update)).toContainEqual(
			expect.objectContaining({
				sessionUpdate: "usage_update",
				cost: expect.objectContaining({ amount: 0.25 }),
			}),
		);

		newCost = undefined;
		await agent.prompt({ sessionId: "saved", prompt: [{ type: "text", text: "more" }] });
		await session.costRefresh;
		expect(session.cost).toEqual({ chargedCents: 25, rawCostCents: 50 });
		expect(session.chatCosts.get("agent-new")).toEqual({ chargedCents: 25, rawCostCents: 50 });
	});
});

it("resolves a relative or untidy cwd for a new session", async () => {
	const { agent } = await startAdapter();

	const { sessionId } = await agent.newSession(newSessionRequest({ cwd: "/tmp/project/x/.." }));

	expect(getSessionState(agent, sessionId).cwd).toBe("/tmp/project");
});
