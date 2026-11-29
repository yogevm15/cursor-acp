import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
	ClientCapabilities,
	PromptResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import type {
	ExtendedLoadSessionResponse,
	ExtendedNewSessionResponse,
} from "../legacy-session-models.js";
import {
	CreateNativeSessionOptions,
	NativeModeId,
	NativeSessionBackend,
	NativeSessionCallbacks,
} from "../cursor-native-acp-client.js";
import { CursorAcpAgent } from "../cursor-acp-agent.js";
import type { CursorAcpClient } from "../cursor-acp-client.js";
import type { CursorStreamEvent, RunPromptOptions } from "../cursor-cli-runner.js";
import type { SteerOutcome } from "../cursor-runner.js";
import {
	findHistoryForkPoint,
	readSessionMeta,
	recordAssistantMessage,
	recordSessionMeta,
	recordUserMessage,
	sessionFilePath,
} from "../session-storage.js";
import type { CursorModelDescriptor } from "../slash-commands.js";
import {
	agentTestAccess,
	ensureNativeBackend,
	getSessionState,
	initRequest,
	newSessionRequest,
} from "./test-support.js";
import type { LegacyPromptHandler, TestCliRunner } from "./test-support.js";

class FakeClient implements CursorAcpClient {
	updates: SessionNotification[] = [];
	permissionCalls: RequestPermissionRequest[] = [];
	extMethodCalls: { method: string; params: Record<string, unknown> }[] = [];
	extNotificationCalls: { method: string; params: Record<string, unknown> }[] = [];
	extMethodResponses: Record<string, Record<string, unknown>> = {};

	async sessionUpdate(params: SessionNotification): Promise<void> {
		this.updates.push(params);
	}

	async requestPermission(params: RequestPermissionRequest): Promise<RequestPermissionResponse> {
		this.permissionCalls.push(params);
		const allowOption = params.options.find((option) => option.kind.startsWith("allow"));
		return {
			outcome: {
				outcome: "selected",
				optionId: allowOption?.optionId ?? params.options[0]?.optionId ?? "allow-once",
			},
		};
	}

	async extMethod(
		method: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		this.extMethodCalls.push({ method, params });
		return this.extMethodResponses[method] ?? {};
	}

	async extNotification(method: string, params: Record<string, unknown>): Promise<void> {
		this.extNotificationCalls.push({ method, params });
	}

	async readTextFile(): Promise<{ content: string }> {
		return { content: "" };
	}

	async writeTextFile(): Promise<Record<string, never>> {
		return {};
	}
}

class FakeNativeBackend implements NativeSessionBackend {
	alive = true;
	closeCalls = 0;
	createCalls = 0;
	loadCalls: string[] = [];
	modeCalls: NativeModeId[] = [];
	modelCalls: string[] = [];
	nativeSessionId: string | undefined;
	promptCalls: string[] = [];
	promptHandler?: (promptText: string) => Promise<PromptResponse>;

	constructor(
		readonly options: CreateNativeSessionOptions,
		readonly callbacks: NativeSessionCallbacks,
		private readonly index: number,
		private readonly backendOptions: {
			createCurrentModelId?: string;
			createCurrentModeId?: NativeModeId;
			createSessionBlocker?: Promise<void>;
			createSessionBlockers?: Array<Promise<void> | undefined>;
		} = {},
	) {
		this.nativeSessionId = `native-${index}`;
	}

	async cancel(): Promise<void> {}

	async close(): Promise<void> {
		this.alive = false;
		this.closeCalls += 1;
	}

	async createSessionBackend(): Promise<ExtendedNewSessionResponse> {
		this.createCalls += 1;
		await (this.backendOptions.createSessionBlocker ??
			this.backendOptions.createSessionBlockers?.[this.index - 1]);
		const currentModelId =
			this.backendOptions.createCurrentModelId ?? this.options.modelId ?? "auto";
		await this.callbacks.onSessionUpdate({
			sessionId: this.nativeSessionId!,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: [
					{ name: "commit", description: "Commit helper", input: null },
					{ name: "mode", description: "Native mode", input: null },
				],
			},
		});

		return {
			sessionId: this.nativeSessionId!,
			models: {
				currentModelId,
				availableModels: [
					{
						modelId: currentModelId,
						name: currentModelId === "auto" ? "Auto" : currentModelId,
						description: currentModelId === "auto" ? "Auto" : currentModelId,
					},
				],
			},
			modes: {
				currentModeId: this.backendOptions.createCurrentModeId ?? "agent",
				availableModes: [
					{ id: "agent", name: "Agent", description: "Agent mode" },
					{ id: "plan", name: "Plan", description: "Plan mode" },
					{ id: "ask", name: "Ask", description: "Ask mode" },
				],
			},
		};
	}

	async loadSessionBackend(nativeSessionId: string): Promise<ExtendedLoadSessionResponse> {
		this.loadCalls.push(nativeSessionId);
		this.nativeSessionId = nativeSessionId;
		await this.callbacks.onSessionUpdate({
			sessionId: this.nativeSessionId!,
			update: {
				sessionUpdate: "available_commands_update",
				availableCommands: [
					{ name: "commit", description: "Commit helper", input: null },
					{ name: "mode", description: "Native mode", input: null },
				],
			},
		});

		return {
			models: {
				currentModelId: "gpt-5.4-medium",
				availableModels: [
					{ modelId: "gpt-5.4-medium", name: "GPT-5.4", description: "GPT-5.4" },
					{
						modelId: "gpt-5.4-medium-fast",
						name: "GPT-5.4 Fast",
						description: "GPT-5.4 Fast",
					},
					{ modelId: "gpt-5.2", name: "GPT-5.2", description: "GPT-5.2" },
				],
			},
			modes: {
				currentModeId: "agent",
				availableModes: [
					{ id: "agent", name: "Agent", description: "Agent mode" },
					{ id: "plan", name: "Plan", description: "Plan mode" },
					{ id: "ask", name: "Ask", description: "Ask mode" },
				],
			},
		};
	}

	async prompt(promptText: string): Promise<PromptResponse> {
		this.promptCalls.push(promptText);
		if (this.promptHandler) {
			return await this.promptHandler(promptText);
		}

		return { stopReason: "end_turn" };
	}

	async restartBackend(): Promise<ExtendedNewSessionResponse> {
		return await this.createSessionBackend();
	}

	async setNativeMode(modeId: NativeModeId): Promise<Record<string, never>> {
		this.modeCalls.push(modeId);
		await this.callbacks.onSessionUpdate({
			sessionId: this.nativeSessionId!,
			update: {
				sessionUpdate: "current_mode_update",
				currentModeId: modeId,
			},
		});
		return {};
	}

	async setNativeModel(modelId: string): Promise<Record<string, never>> {
		this.modelCalls.push(modelId);
		return {};
	}

	/** Simulate native `agent acp` invoking a Cursor extension RPC toward the client. */
	async simulateNativeExtMethod(
		method: string,
		params: Record<string, unknown>,
	): Promise<Record<string, unknown>> {
		if (!this.callbacks.onExtMethod) {
			throw new Error("onExtMethod not wired");
		}

		return await this.callbacks.onExtMethod(method, params);
	}

	async simulateNativeExtNotification(
		method: string,
		params: Record<string, unknown>,
	): Promise<void> {
		if (!this.callbacks.onExtNotification) {
			throw new Error("onExtNotification not wired");
		}

		await this.callbacks.onExtNotification(method, params);
	}
}

function createAgentTestHarness(
	backendOptions: {
		createCurrentModelId?: string;
		createCurrentModeId?: NativeModeId;
		createSessionBlocker?: Promise<void>;
		createSessionBlockers?: Array<Promise<void> | undefined>;
		models?: CursorModelDescriptor[];
		promptRetryDelaysMs?: number[];
		forkChat?: TestCliRunner["forkChat"];
		getChatCost?: TestCliRunner["getChatCost"];
		closeChat?: TestCliRunner["closeChat"];
		dispose?: TestCliRunner["dispose"];
		/** The login check waits for this promise. */
		authStatusBlocker?: Promise<void>;
	} = {},
) {
	const backends: FakeNativeBackend[] = [];
	const client = new FakeClient();
	let legacyPromptHandler: LegacyPromptHandler | undefined;
	let steerHandler: ((text: string) => Promise<SteerOutcome>) | undefined;
	const legacyPromptCalls: {
		promptText: string;
		backendSessionId?: string;
		reviewPolicy?: RunPromptOptions["reviewPolicy"];
		thinkingLevel?: string;
		fastValue?: string;
		contextValue?: string;
	}[] = [];

	const runner: TestCliRunner = {
		async createChat() {
			return "legacy-chat-1";
		},
		...(backendOptions.forkChat ? { forkChat: backendOptions.forkChat } : {}),
		...(backendOptions.getChatCost ? { getChatCost: backendOptions.getChatCost } : {}),
		...(backendOptions.closeChat ? { closeChat: backendOptions.closeChat } : {}),
		...(backendOptions.dispose ? { dispose: backendOptions.dispose } : {}),
		async listModels() {
			return (
				backendOptions.models ?? [
					{ modelId: "auto", name: "Auto", current: true },
					{ modelId: "gpt-5.4-medium", name: "GPT-5.4" },
					{ modelId: "gpt-5.4-medium-fast", name: "GPT-5.4 Fast" },
					{ modelId: "gpt-5.2", name: "GPT-5.2" },
					{ modelId: "claude-4.5-opus-high", name: "Opus 4.5" },
				]
			);
		},
		startPrompt(options: RunPromptOptions) {
			legacyPromptCalls.push({
				promptText: options.prompt,
				backendSessionId: options.backendSessionId,
				reviewPolicy: options.reviewPolicy,
				thinkingLevel: options.thinkingLevel,
				fastValue: options.fastValue,
				contextValue: options.contextValue,
			});
			const completed = (async () => {
				if (legacyPromptHandler) {
					return await legacyPromptHandler(options.prompt, {
						backendSessionId: options.backendSessionId,
						reviewPolicy: options.reviewPolicy,
						onEvent: options.onEvent,
					});
				}
				return {
					events: [],
					resultEvent: { type: "result", subtype: "success", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			})();
			return {
				completed,
				cancel() {},
				...(steerHandler ? { steer: steerHandler } : {}),
			};
		},
	};

	const agent = new CursorAcpAgent(client, {
		auth: {
			async status() {
				await backendOptions.authStatusBlocker;
				return { loggedIn: true as const, account: "u@e", raw: "" };
			},
			async ensureLoggedIn() {
				return { loggedIn: true as const, account: "u@e", raw: "" };
			},
			async login() {
				return { code: 0, stdout: "", stderr: "" };
			},
			async logout() {
				return { code: 0, stdout: "", stderr: "" };
			},
		},
		runner,
		promptRetryDelaysMs: backendOptions.promptRetryDelaysMs ?? [],
		costRefreshDelaysMs: [0],
		createNativeClient(options, callbacks) {
			const backend = new FakeNativeBackend(
				options,
				callbacks,
				backends.length + 1,
				backendOptions,
			);
			backends.push(backend);
			return backend;
		},
	});

	return {
		agent,
		backends,
		client,
		legacyPromptCalls,
		setLegacyPromptHandler(handler: LegacyPromptHandler) {
			legacyPromptHandler = handler;
		},
		setSteerHandler(handler: (text: string) => Promise<SteerOutcome>) {
			steerHandler = handler;
		},
	};
}

function createLoggedOutAgentTestHarness() {
	const backends: FakeNativeBackend[] = [];
	const client = new FakeClient();

	const agent = new CursorAcpAgent(client, {
		auth: {
			async status() {
				return { loggedIn: false as const, raw: "" };
			},
			async ensureLoggedIn() {
				return { loggedIn: false as const, raw: "" };
			},
			async login() {
				return { code: 0, stdout: "", stderr: "" };
			},
			async logout() {
				return { code: 0, stdout: "", stderr: "" };
			},
		},
		runner: {
			async listModels() {
				return [{ modelId: "auto", name: "Auto", current: true }];
			},
			async createChat() {
				return "legacy-chat-1";
			},
			startPrompt() {
				return {
					completed: Promise.resolve({
						events: [],
						resultEvent: { type: "result", subtype: "success", is_error: false },
						stderr: "",
						exitCode: 0,
					}),
					cancel() {},
				};
			},
		},
		createNativeClient(options, callbacks) {
			const backend = new FakeNativeBackend(options, callbacks, backends.length + 1);
			backends.push(backend);
			return backend;
		},
	});

	return { agent, backends, client };
}

async function startNativeBackend(agent: CursorAcpAgent, sessionId: string): Promise<void> {
	await ensureNativeBackend(agent, sessionId);
}

async function waitForScheduledUpdates(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

function assistantText(text: string): CursorStreamEvent {
	return { type: "assistant", message: { content: [{ type: "text", text }] } };
}

function thinkingText(text: string): CursorStreamEvent {
	return { type: "thinking", subtype: "delta", text };
}

function shellToolCall(callId: string, subtype: "started" | "completed"): CursorStreamEvent {
	return {
		type: "tool_call",
		subtype,
		call_id: callId,
		tool_call: {
			shellToolCall: {
				args: { command: "ls" },
				...(subtype === "completed" ? { result: { success: { stdout: "a.txt" } } } : {}),
			},
		},
	};
}

function successResult() {
	return {
		events: [],
		resultEvent: { type: "result", subtype: "success", is_error: false },
		stderr: "",
		exitCode: 0,
	};
}

function isAgentText(text: string): (notification: SessionNotification) => boolean {
	return (notification) =>
		notification.update.sessionUpdate === "agent_message_chunk" &&
		notification.update.content.type === "text" &&
		notification.update.content.text === text;
}

/** The ACP `messageId` of each text and thought chunk, as `kind:text:id`. */
function chunkMessageIds(updates: SessionNotification[]): Array<[string, string, string]> {
	return updates.flatMap((notification): Array<[string, string, string]> => {
		const update = notification.update;
		if (
			(update.sessionUpdate === "agent_message_chunk" ||
				update.sessionUpdate === "agent_thought_chunk") &&
			update.content.type === "text"
		) {
			return [[update.sessionUpdate, update.content.text, update.messageId ?? ""]];
		}
		return [];
	});
}

/** The user and assistant entries of a session history file, as `role: text`. */
async function historyLines(cwd: string, sessionId: string): Promise<string[]> {
	const content = await readFile(sessionFilePath(cwd, sessionId), "utf8");
	return content
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { type: string; message?: { content: string } })
		.filter((entry) => entry.type === "user" || entry.type === "assistant")
		.map((entry) => `${entry.type}: ${entry.message?.content ?? ""}`);
}

const originalCursorAcpConfigDir = process.env.CURSOR_ACP_CONFIG_DIR;
let tempConfigDir: string | undefined;

beforeEach(async () => {
	tempConfigDir = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-agent-config-"));
	process.env.CURSOR_ACP_CONFIG_DIR = tempConfigDir;
});

afterEach(async () => {
	if (originalCursorAcpConfigDir) {
		process.env.CURSOR_ACP_CONFIG_DIR = originalCursorAcpConfigDir;
	} else {
		delete process.env.CURSOR_ACP_CONFIG_DIR;
	}
	if (tempConfigDir) {
		await rm(tempConfigDir, { recursive: true, force: true });
		tempConfigDir = undefined;
	}
});

describe("CursorAcpAgent", () => {
	it("handles adapter slash commands without invoking native prompt", async () => {
		const { agent, client, legacyPromptCalls } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/status" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(legacyPromptCalls).toHaveLength(0);
		expect(client.updates.some((u) => u.update?.sessionUpdate === "agent_message_chunk")).toBe(
			true,
		);
	});

	it("advertises builtin slash commands during newSession without starting native ACP", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await waitForScheduledUpdates();

		expect(backends).toHaveLength(0);
		const commandsUpdate = client.updates.find(
			(update) => update.update?.sessionUpdate === "available_commands_update",
		);
		const names =
			commandsUpdate?.update.sessionUpdate === "available_commands_update"
				? commandsUpdate.update.availableCommands.map((command) => command.name)
				: undefined;
		expect(names ?? []).toContain("help");
		expect(names ?? []).toContain("mode");
	});

	it("forwards colliding slash commands to the native backend", async () => {
		const { agent, legacyPromptCalls } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/mode plan" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(legacyPromptCalls.map((call) => call.promptText)).toEqual(["/mode plan"]);
		expect(agentTestAccess(agent).sessions[session.sessionId]?.modeId).toBe("auto-review");
	});

	it("forwards native slash commands when advertised with a leading slash", async () => {
		const { agent, legacyPromptCalls } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		agentTestAccess(agent).sessions[session.sessionId].nativeAvailableCommands = [
			{ name: "/mode", description: "Native mode", input: null },
		];

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/mode ask" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(legacyPromptCalls.map((call) => call.promptText)).toEqual(["/mode ask"]);
	});

	it("forwards native mcp slash commands across equivalent spellings", async () => {
		const { agent, legacyPromptCalls } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		agentTestAccess(agent).sessions[session.sessionId].nativeAvailableCommands = [
			{ name: "mcp:github:issue", description: "MCP issue helper", input: null },
		];

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/mcp:github:issue 123" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(legacyPromptCalls.map((call) => call.promptText)).toEqual(["/mcp:github:issue 123"]);
	});

	it("merges native available commands with wrapper built-ins", async () => {
		const { agent, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);
		await new Promise((resolve) => setTimeout(resolve, 0));

		const commandsUpdate = client.updates.find(
			(update) => update.update?.sessionUpdate === "available_commands_update",
		);
		const names =
			commandsUpdate?.update.sessionUpdate === "available_commands_update"
				? commandsUpdate.update.availableCommands.map((command) => command.name)
				: undefined;
		expect(names ?? []).toContain("help");
		expect(names ?? []).toContain("mode");
		expect(names ?? []).toContain("commit");
		expect((names ?? []).filter((name) => name === "mode")).toHaveLength(1);
	});

	it("advertises custom slash commands and skills with native command updates", async () => {
		const workspace = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-commands-"));
		await mkdir(path.join(workspace, ".cursor", "commands"), { recursive: true });
		await mkdir(path.join(workspace, ".cursor", "skills", "workspace-skill"), {
			recursive: true,
		});
		await writeFile(
			path.join(workspace, ".cursor", "commands", "review-local.md"),
			["---", "description: Review local changes", "---", "Review $ARGUMENTS"].join("\n"),
			"utf8",
		);
		await writeFile(
			path.join(workspace, ".cursor", "skills", "workspace-skill", "SKILL.md"),
			[
				"---",
				"name: workspace-skill",
				"description: Workspace skill",
				"---",
				"Use workspace skill.",
			].join("\n"),
			"utf8",
		);

		try {
			const { agent, client } = createAgentTestHarness();

			await agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: {},
				}),
			);
			await agent.newSession(
				newSessionRequest({
					cwd: workspace,
					mcpServers: [],
				}),
			);
			await waitForScheduledUpdates();

			const commandsUpdate = client.updates.find(
				(update) => update.update?.sessionUpdate === "available_commands_update",
			);
			const names =
				commandsUpdate?.update.sessionUpdate === "available_commands_update"
					? commandsUpdate.update.availableCommands.map((command) => command.name)
					: [];

			expect(names).toContain("review-local");
			expect(names).toContain("workspace-skill");
			expect(names).toContain("help");
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it("expands custom slash commands and skills before prompting Cursor", async () => {
		const workspace = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-prompts-"));
		await mkdir(path.join(workspace, ".cursor", "commands"), { recursive: true });
		await mkdir(path.join(workspace, ".cursor", "skills", "workspace-skill"), {
			recursive: true,
		});
		await writeFile(
			path.join(workspace, ".cursor", "commands", "review-local.md"),
			"Review these changes: $ARGUMENTS",
			"utf8",
		);
		await writeFile(
			path.join(workspace, ".cursor", "skills", "workspace-skill", "SKILL.md"),
			[
				"---",
				"name: workspace-skill",
				"description: Workspace skill",
				"---",
				"Skill body",
			].join("\n"),
			"utf8",
		);

		try {
			const { agent, legacyPromptCalls } = createAgentTestHarness();

			await agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: {},
				}),
			);
			const session = await agent.newSession(
				newSessionRequest({
					cwd: workspace,
					mcpServers: [],
				}),
			);

			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "/review-local src" }],
			});
			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "/workspace-skill" }],
			});

			expect(legacyPromptCalls.map((call) => call.promptText)).toEqual([
				"Review these changes: src",
				"Skill body",
			]);
		} finally {
			await rm(workspace, { recursive: true, force: true });
		}
	});

	it("forwards native Cursor extension methods to the outer client with wrapper session id", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		client.extMethodResponses["cursor/ask_question"] = { picked: "a" };
		const backend = backends[0]!;
		const result = await backend.simulateNativeExtMethod("cursor/ask_question", {
			sessionId: backend.nativeSessionId,
			questionId: "q1",
		});

		expect(result).toEqual({ picked: "a" });
		expect(client.extMethodCalls).toEqual([
			{
				method: "cursor/ask_question",
				params: { sessionId: session.sessionId, questionId: "q1" },
			},
		]);

		await backend.simulateNativeExtNotification("cursor/update_todos", {
			sessionId: backend.nativeSessionId,
			todos: [],
		});
		expect(client.extNotificationCalls).toEqual([
			{
				method: "cursor/update_todos",
				params: { sessionId: session.sessionId, todos: [] },
			},
		]);
	});

	it("creates sessions before auth and defers native backend startup until first prompt", async () => {
		const { agent, backends } = createLoggedOutAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		expect(session.models?.currentModelId).toBe("auto");
		expect(backends).toHaveLength(0);

		await expect(
			agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hello" }],
			}),
		).rejects.toThrow("Authentication required");

		expect(backends).toHaveLength(0);
	});

	it("exposes listed models in newSession model listing", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		expect(session.models?.currentModelId).toBe("auto");
		expect(session.models?.availableModels.map((model) => model.modelId)).toEqual([
			"auto",
			"gpt-5.4-medium",
			"gpt-5.4-medium-fast",
			"gpt-5.2",
			"claude-4.5-opus-high",
		]);
	});

	it("returns newSession without starting native backend warm-up", async () => {
		let unblockWarmup!: () => void;
		const createSessionBlocker = new Promise<void>((resolve) => {
			unblockWarmup = resolve;
		});
		const { agent, backends } = createAgentTestHarness({ createSessionBlocker });

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		// An empty workspace, because session setup scans the workspace for skills.
		const cwd = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-warmup-"));
		try {
			const newSessionPromise = agent.newSession({ cwd, mcpServers: [] });

			await expect(
				Promise.race([
					newSessionPromise.then((session) => session.models?.currentModelId),
					new Promise((resolve) => setTimeout(() => resolve("blocked"), 1_000)),
				]),
			).resolves.toBe("auto");
			expect(backends).toHaveLength(0);

			unblockWarmup();
			await newSessionPromise;
			await waitForScheduledUpdates();
		} finally {
			await rm(cwd, { recursive: true, force: true });
		}
	});

	it("prefers CLI model ids over native config-style model ids to avoid duplicates", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		const internalSession = agentTestAccess(agent).sessions[session.sessionId];
		await agentTestAccess(agent).applyNativeSessionModelsAndModes(internalSession, {
			models: {
				currentModelId: "default[]",
				availableModels: [
					{ modelId: "default[]", name: "default", description: "default" },
					{
						modelId: "gpt-5.4[reasoning=medium,context=272k,fast=false]",
						name: "gpt-5.4",
						description: "gpt-5.4",
					},
					{
						modelId: "gpt-5.4-mini[reasoning=medium]",
						name: "gpt-5.4-mini",
						description: "gpt-5.4-mini",
					},
				],
			},
		});

		expect(internalSession.nativeSessionModels?.currentModelId).toBe("auto");
		expect(
			internalSession.nativeSessionModels?.availableModels.map((model) => model.modelId),
		).toEqual([
			"auto",
			"gpt-5.4-medium",
			"gpt-5.4-medium-fast",
			"gpt-5.2",
			"claude-4.5-opus-high",
		]);
	});

	it("uses auto-review mode by default", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		expect(session.modes?.currentModeId).toBe("auto-review");
	});

	it("honors requested auto-review mode when creating a new session", async () => {
		const { agent, client, legacyPromptCalls } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				modeId: "auto-review",
			}),
		);

		expect(session.modes?.currentModeId).toBe("auto-review");
		expect(session.modes?.availableModes?.map((mode) => mode.id)).toEqual([
			"auto-review",
			"yolo",
			"ask",
			"plan",
		]);

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run pwd" }],
		});

		expect(legacyPromptCalls[0]).toMatchObject({
			reviewPolicy: "auto-review",
		});
		expect(client.permissionCalls).toHaveLength(0);
	});

	it("honors requested yolo mode when creating a new session", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				modeId: "yolo",
			}),
		);

		expect(session.modes?.currentModeId).toBe("yolo");

		await startNativeBackend(agent, session.sessionId);
		backends[0]!.promptHandler = async () => {
			const response = await backends[0]!.callbacks.onRequestPermission({
				sessionId: backends[0]!.nativeSessionId!,
				options: [
					{
						optionId: "allow-always",
						kind: "allow_always",
						name: "Always allow",
					},
				],
				toolCall: {
					toolCallId: "t1",
					title: "`pwd`",
					rawInput: { command: "pwd" },
				},
			});
			expect(response).toMatchObject({
				outcome: {
					outcome: "selected",
					optionId: "allow-always",
				},
			});
			return { stopReason: "end_turn" };
		};

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run pwd" }],
		});

		expect(client.permissionCalls).toHaveLength(0);
	});

	it("accepts snake_case default_mode from ACP clients", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_mode: "yolo",
			}),
		);

		expect(session.modes?.currentModeId).toBe("yolo");

		await startNativeBackend(agent, session.sessionId);
		backends[0]!.promptHandler = async () => {
			const response = await backends[0]!.callbacks.onRequestPermission({
				sessionId: backends[0]!.nativeSessionId!,
				options: [
					{
						optionId: "allow-always",
						kind: "allow_always",
						name: "Always allow",
					},
				],
				toolCall: {
					toolCallId: "t1",
					title: "`pwd`",
					rawInput: { command: "pwd" },
				},
			});
			expect(response).toMatchObject({
				outcome: {
					outcome: "selected",
					optionId: "allow-always",
				},
			});
			return { stopReason: "end_turn" };
		};

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run pwd" }],
		});

		expect(client.permissionCalls).toHaveLength(0);
	});

	it("accepts snake_case default_model from ACP clients", async () => {
		const { agent, backends } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_model: "gpt-5.2",
			}),
		);

		expect(session.models?.currentModelId).toBe("gpt-5.2");

		await startNativeBackend(agent, session.sessionId);
		expect(backends[0]!.options.modelId).toBe("gpt-5.2");
	});

	it("normalizes legacy default_model syntax from ACP clients", async () => {
		const { agent, backends } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_model: "gpt-5.4-medium[fast=true]",
			}),
		);

		expect(session.models?.currentModelId).toBe("gpt-5.4-medium-fast");

		await startNativeBackend(agent, session.sessionId);
		expect(backends[0]!.options.modelId).toBe("gpt-5.4-medium-fast");
	});

	it("accepts default_config_options mode and model from ACP clients", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_config_options: {
					mode: "yolo",
					model: "gpt-5.2",
				},
			}),
		);

		expect(session.modes?.currentModeId).toBe("yolo");
		expect(session.models?.currentModelId).toBe("gpt-5.2");
		expect(session.configOptions?.find((option) => option.id === "mode")?.currentValue).toBe(
			"yolo",
		);
		expect(session.configOptions?.find((option) => option.id === "model")?.currentValue).toBe(
			"gpt-5.2",
		);
	});

	it("accepts fast and thinking defaults from ACP config options", async () => {
		const { agent, backends } = createAgentTestHarness({
			models: [
				{ modelId: "auto", name: "Auto", current: true },
				{ modelId: "gpt-5.4-medium", name: "GPT-5.4" },
				{ modelId: "gpt-5.4-medium-fast", name: "GPT-5.4 Fast" },
				{ modelId: "gpt-5.4-high", name: "GPT-5.4 High" },
				{ modelId: "gpt-5.4-high-fast", name: "GPT-5.4 High Fast" },
			],
		});

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_config_options: {
					model: "gpt-5.4-medium",
					thinking: "high",
					fast: "true",
				},
			}),
		);

		expect(session.models?.currentModelId).toBe("gpt-5.4-high-fast");
		expect(session.configOptions?.find((option) => option.id === "thinking")).toMatchObject({
			currentValue: "high",
			category: "thought_level",
		});
		expect(session.configOptions?.find((option) => option.id === "fast")).toMatchObject({
			currentValue: "true",
			category: "model_config",
		});
		expect(session.configOptions?.map((option) => option.id)).toEqual([
			"mode",
			"model",
			"fast",
			"thinking",
		]);

		await startNativeBackend(agent, session.sessionId);
		expect(backends[0]!.options.modelId).toBe("gpt-5.4-high-fast");
	});

	it("exposes fast config when only the base model variant is listed initially", async () => {
		const { agent } = createAgentTestHarness({
			models: [{ modelId: "composer-2.5", name: "Composer 2.5", current: true }],
		});

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_model: "composer-2.5-fast",
			}),
		);

		expect(session.models?.currentModelId).toBe("composer-2.5-fast");
		expect(session.configOptions?.map((option) => option.id)).toEqual([
			"mode",
			"model",
			"fast",
		]);
		expect(session.configOptions?.find((option) => option.id === "fast")).toMatchObject({
			currentValue: "true",
		});
	});

	it("exposes a fast toggle and reasoning selector for parameterized SDK models", async () => {
		const { agent, client } = createAgentTestHarness({
			models: [
				{ modelId: "auto", name: "Auto", current: true },
				{
					modelId: "grok-4.6",
					name: "Cursor Grok 4.6",
					parameters: [
						{
							id: "effort",
							displayName: "Effort",
							values: [
								{ value: "low", displayName: "Low" },
								{ value: "high", displayName: "High" },
							],
						},
						{
							id: "fast",
							displayName: "Fast",
							values: [{ value: "false" }, { value: "true", displayName: "Fast" }],
						},
					],
					variants: [
						{
							params: [
								{ id: "effort", value: "high" },
								{ id: "fast", value: "true" },
							],
							isDefault: true,
						},
					],
				},
			],
		});
		await agent.initialize(
			initRequest({
				clientCapabilities: { session: { configOptions: { boolean: {} } } },
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		expect(session.models?.currentModelId).toBe("auto");
		expect(session.configOptions?.map((option) => option.id)).toEqual(["mode", "model"]);

		client.updates.length = 0;
		const modelResponse = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "model",
			value: "grok-4.6",
		});
		const fast = modelResponse.configOptions.find((option) => option.id === "fast");
		const thinking = modelResponse.configOptions.find((option) => option.id === "thinking");

		expect(fast).toMatchObject({
			type: "boolean",
			category: "model_config",
			currentValue: true,
		});
		expect(thinking).toMatchObject({
			type: "select",
			name: "Effort",
			category: "thought_level",
			currentValue: "high",
		});
		const modelConfigUpdate = client.updates.find(
			(update) => update.update.sessionUpdate === "config_option_update",
		);
		expect(modelConfigUpdate?.update).toEqual({
			sessionUpdate: "config_option_update",
			configOptions: modelResponse.configOptions,
		});

		const thinkingResponse = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "thinking",
			value: "low",
		});
		expect(
			thinkingResponse.configOptions.find((option) => option.id === "thinking"),
		).toMatchObject({
			currentValue: "low",
		});

		const response = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "fast",
			type: "boolean",
			value: false,
		});
		expect(response.configOptions.find((option) => option.id === "fast")).toMatchObject({
			type: "boolean",
			currentValue: false,
		});
	});

	it("exposes a context window selector and reports context usage", async () => {
		const { agent, client, legacyPromptCalls, setLegacyPromptHandler } = createAgentTestHarness(
			{
				models: [
					{
						modelId: "claude-opus-5-5",
						name: "Opus 5.5",
						current: true,
						parameters: [
							{
								id: "context",
								displayName: "Context",
								values: [{ value: "300k" }, { value: "1m" }],
							},
						],
						variants: [{ params: [{ id: "context", value: "300k" }], isDefault: true }],
					},
				],
			},
		);
		await agent.initialize(initRequest({ clientCapabilities: {} }));
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_config_options: { model: "claude-opus-5-5" },
			}),
		);

		expect(session.configOptions?.find((option) => option.id === "context")).toMatchObject({
			type: "select",
			name: "Context",
			category: "model_config",
			currentValue: "300k",
		});

		setLegacyPromptHandler(async (_promptText, options) => {
			await options.onEvent?.({
				type: "usage",
				usage: {
					inputTokens: 20_000,
					outputTokens: 400,
					cacheReadTokens: 15_000,
					cacheWriteTokens: 0,
					totalTokens: 35_400,
				},
				model_calls: 1,
			});
			return {
				events: [],
				resultEvent: { type: "result", subtype: "success", is_error: false },
				stderr: "",
				exitCode: 0,
			};
		});
		client.updates.length = 0;
		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "hello" }],
		});

		expect(legacyPromptCalls[0]?.contextValue).toBe("300k");
		expect(response.usage).toEqual({
			totalTokens: 35_400,
			inputTokens: 20_000,
			outputTokens: 400,
			cachedReadTokens: 15_000,
			cachedWriteTokens: 0,
		});
		expect(
			client.updates.find((update) => update.update.sessionUpdate === "usage_update")?.update,
		).toEqual({ sessionUpdate: "usage_update", used: 20_400, size: 300_000 });

		client.updates.length = 0;
		const contextResponse = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "context",
			value: "1m",
		});
		expect(
			contextResponse.configOptions.find((option) => option.id === "context"),
		).toMatchObject({ currentValue: "1m" });
		expect(client.updates.map((update) => update.update.sessionUpdate)).toEqual([
			"config_option_update",
			"usage_update",
		]);
		expect(client.updates[1]?.update).toMatchObject({ used: 20_400, size: 1_000_000 });

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "again" }],
		});
		expect(legacyPromptCalls[1]?.contextValue).toBe("1m");

		await expect(
			agent.setSessionConfigOption({
				sessionId: session.sessionId,
				configId: "context",
				value: "2m",
			}),
		).rejects.toThrow();
	});

	it("exposes boolean thinking and fast parameters as toggles and applies their values", async () => {
		const models: CursorModelDescriptor[] = [
			{
				modelId: "gpt-5.6-sol",
				name: "GPT-5.6 Sol",
				current: true,
				parameters: [
					{
						id: "reasoning",
						displayName: "Thinking",
						values: [
							{ value: "false", displayName: "Off" },
							{ value: "true", displayName: "On" },
						],
					},
					{
						id: "fast",
						values: [{ value: "false" }, { value: "true" }],
					},
				],
				variants: [
					{
						params: [
							{ id: "reasoning", value: "true" },
							{ id: "fast", value: "true" },
						],
						isDefault: true,
					},
				],
			},
		];
		const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-toggle-state-"));
		process.env.CURSOR_ACP_CONFIG_DIR = tempRoot;
		const { agent, client, legacyPromptCalls } = createAgentTestHarness({ models });
		await agent.initialize(
			initRequest({ clientCapabilities: { session: { configOptions: { boolean: {} } } } }),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp/toggle-project",
				default_config_options: { thinking: false, fast: false },
			}),
		);

		expect(session.configOptions?.find((option) => option.id === "thinking")).toMatchObject({
			type: "boolean",
			currentValue: false,
		});
		expect(session.configOptions?.find((option) => option.id === "fast")).toMatchObject({
			type: "boolean",
			currentValue: false,
		});

		client.updates.length = 0;
		const thinkingOnResponse = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "thinking",
			type: "boolean",
			value: true,
		});
		expect(
			thinkingOnResponse.configOptions.find((option) => option.id === "thinking"),
		).toMatchObject({ type: "boolean", currentValue: true });
		expect(client.updates[client.updates.length - 1]?.update).toEqual({
			sessionUpdate: "config_option_update",
			configOptions: thinkingOnResponse.configOptions,
		});
		const fastOnResponse = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "fast",
			type: "boolean",
			value: true,
		});
		expect(fastOnResponse.configOptions.find((option) => option.id === "fast")).toMatchObject({
			type: "boolean",
			currentValue: true,
		});
		expect(client.updates[client.updates.length - 1]?.update).toEqual({
			sessionUpdate: "config_option_update",
			configOptions: fastOnResponse.configOptions,
		});

		await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "thinking",
			type: "boolean",
			value: false,
		});
		const fastOffResponse = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "fast",
			type: "boolean",
			value: false,
		});
		expect(client.updates[client.updates.length - 1]?.update).toEqual({
			sessionUpdate: "config_option_update",
			configOptions: fastOffResponse.configOptions,
		});

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "hello" }],
		});
		expect(legacyPromptCalls[0]).toMatchObject({
			thinkingLevel: "false",
			fastValue: "false",
		});

		const reloadedHarness = createAgentTestHarness({ models });
		await reloadedHarness.agent.initialize(
			initRequest({ clientCapabilities: { session: { configOptions: { boolean: {} } } } }),
		);
		const loaded = await reloadedHarness.agent.loadSession({
			sessionId: session.sessionId,
			cwd: "/tmp/toggle-project",
			mcpServers: [],
		});
		expect(loaded.configOptions?.find((option) => option.id === "thinking")).toMatchObject({
			type: "boolean",
			currentValue: false,
		});
		expect(loaded.configOptions?.find((option) => option.id === "fast")).toMatchObject({
			type: "boolean",
			currentValue: false,
		});

		delete process.env.CURSOR_ACP_CONFIG_DIR;
		await rm(tempRoot, { recursive: true, force: true });
	});

	it("falls back to selectors for boolean-shaped parameters on legacy clients", async () => {
		const { agent } = createAgentTestHarness({
			models: [
				{
					modelId: "gpt-5.6-sol",
					name: "GPT-5.6 Sol",
					current: true,
					parameters: [
						{ id: "thinking", values: [{ value: "false" }, { value: "true" }] },
						{ id: "fast", values: [{ value: "false" }, { value: "true" }] },
					],
				},
			],
		});
		await agent.initialize(initRequest({ clientCapabilities: {} }));
		const session = await agent.newSession(newSessionRequest());

		expect(session.configOptions?.find((option) => option.id === "thinking")).toMatchObject({
			type: "select",
			currentValue: "false",
		});
		expect(session.configOptions?.find((option) => option.id === "fast")).toMatchObject({
			type: "select",
			currentValue: "false",
		});
	});

	it("does not start native ACP when a config model changes before first prompt", async () => {
		const { agent, backends } = createAgentTestHarness({
			models: [
				{ modelId: "auto", name: "Auto" },
				{ modelId: "gpt-5.3-codex", name: "Codex 5.3", current: true },
				{ modelId: "composer-2.5", name: "Composer 2.5" },
				{ modelId: "composer-2.5-fast", name: "Composer 2.5 Fast" },
			],
		});

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_model: "gpt-5.3-codex",
			}),
		);

		const response = await agent.setSessionConfigOption({
			sessionId: session.sessionId,
			configId: "model",
			value: "composer-2.5-fast",
		});

		expect(response.configOptions.find((option) => option.id === "model")).toMatchObject({
			currentValue: "composer-2.5-fast",
		});
		expect(response.configOptions.map((option) => option.id)).toEqual([
			"mode",
			"model",
			"fast",
		]);

		const internalSession = agentTestAccess(agent).sessions[session.sessionId]!;
		expect(internalSession.modelId).toBe("composer-2.5-fast");
		expect(backends).toHaveLength(0);
		expect(agentTestAccess(agent).buildConfigOptions(internalSession)).toEqual(
			response.configOptions,
		);
	});

	it("keeps all config options when mode changes before native warmup completes", async () => {
		let releaseNativeSession!: () => void;
		const createSessionBlocker = new Promise<void>((resolve) => {
			releaseNativeSession = resolve;
		});
		const { agent } = createAgentTestHarness({
			createSessionBlocker,
			models: [
				{ modelId: "auto", name: "Auto", current: true },
				{ modelId: "composer-2.5", name: "Composer 2.5" },
				{ modelId: "composer-2.5-fast", name: "Composer 2.5 Fast" },
			],
		});

		try {
			await agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: {},
				}),
			);
			const session = await agent.newSession(
				newSessionRequest({
					cwd: "/tmp",
					mcpServers: [],
					default_model: "composer-2.5",
				}),
			);

			expect(session.configOptions?.map((option) => option.id)).toEqual([
				"mode",
				"model",
				"fast",
			]);

			const response = await agent.setSessionConfigOption({
				sessionId: session.sessionId,
				configId: "mode",
				value: "yolo",
			});

			expect(response.configOptions.map((option) => option.id)).toEqual([
				"mode",
				"model",
				"fast",
			]);
			expect(response.configOptions.find((option) => option.id === "mode")).toMatchObject({
				currentValue: "yolo",
			});
			expect(response.configOptions.find((option) => option.id === "model")).toMatchObject({
				currentValue: "composer-2.5",
			});
		} finally {
			releaseNativeSession();
		}
	});

	it("restores selected model config when loading a stored session", async () => {
		const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-agent-load-config-"));
		process.env.CURSOR_ACP_CONFIG_DIR = tempRoot;

		try {
			const firstHarness = createAgentTestHarness({
				models: [
					{ modelId: "auto", name: "Auto", current: true },
					{ modelId: "gpt-5.4-medium", name: "GPT-5.4" },
					{ modelId: "gpt-5.2", name: "GPT-5.2" },
				],
			});

			await firstHarness.agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: {},
				}),
			);
			const created = await firstHarness.agent.newSession(
				newSessionRequest({
					cwd: "/tmp/project",
					mcpServers: [],
				}),
			);

			await firstHarness.agent.setSessionConfigOption({
				sessionId: created.sessionId,
				configId: "model",
				value: "gpt-5.2",
			});

			const secondHarness = createAgentTestHarness({
				models: [
					{ modelId: "auto", name: "Auto", current: true },
					{ modelId: "gpt-5.4-medium", name: "GPT-5.4" },
					{ modelId: "gpt-5.2", name: "GPT-5.2" },
				],
			});

			await secondHarness.agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: {},
				}),
			);
			const loaded = await secondHarness.agent.loadSession({
				sessionId: created.sessionId,
				cwd: "/tmp/project",
				mcpServers: [],
			});

			expect(loaded.models?.currentModelId).toBe("gpt-5.2");
			expect(loaded.configOptions?.find((option) => option.id === "model")).toMatchObject({
				currentValue: "gpt-5.2",
			});
		} finally {
			delete process.env.CURSOR_ACP_CONFIG_DIR;
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("uses default_mode from initialize _meta when newSession omits it", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
				_meta: { default_mode: "yolo" },
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		expect(session.modes?.currentModeId).toBe("yolo");
	});

	it("uses default_config_options from initialize when newSession omits them", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {
					_meta: {
						default_config_options: {
							mode: "yolo",
							model: "gpt-5.2",
						},
					},
				},
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		expect(session.modes?.currentModeId).toBe("yolo");
		expect(session.models?.currentModelId).toBe("gpt-5.2");
	});

	it("uses default_model from initialize clientCapabilities._meta when newSession omits it", async () => {
		const { agent, backends } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: { _meta: { default_model: "gpt-5.2" } },
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		expect(session.models?.currentModelId).toBe("gpt-5.2");

		await startNativeBackend(agent, session.sessionId);
		expect(backends[0]!.options.modelId).toBe("gpt-5.2");
	});

	it("uses environment variables as ultimate fallback for defaults", async () => {
		process.env.CURSOR_ACP_DEFAULT_MODE = "yolo";
		process.env.CURSOR_ACP_DEFAULT_MODEL = "gpt-5.4-medium";
		try {
			const { agent } = createAgentTestHarness();

			await agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: {},
				}),
			);

			const session = await agent.newSession(
				newSessionRequest({
					cwd: "/tmp",
					mcpServers: [],
				}),
			);

			expect(session.modes?.currentModeId).toBe("yolo");
			expect(session.models?.currentModelId).toBe("gpt-5.4-medium");
		} finally {
			delete process.env.CURSOR_ACP_DEFAULT_MODE;
			delete process.env.CURSOR_ACP_DEFAULT_MODEL;
		}
	});

	it("newSession params override initialize defaults", async () => {
		const { agent } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
				_meta: { default_mode: "plan" },
			}),
		);

		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				default_mode: "yolo",
			}),
		);

		expect(session.modes?.currentModeId).toBe("yolo");
	});

	it("advertises the ACP terminal auth method when supported", async () => {
		const agent = new CursorAcpAgent(new FakeClient());

		const response = await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: { auth: { terminal: true } },
			}),
		);

		expect(response.authMethods?.[0]).toMatchObject({
			type: "terminal",
			id: "cursor_sdk_login",
			args: ["login"],
		});
	});

	it("records /model before first prompt without starting native ACP", async () => {
		const { agent, backends } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		const recordSpy = vi.spyOn(agentTestAccess(agent), "restartBackend");

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/model gpt-5.4-medium" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(backends).toHaveLength(0);
		expect(recordSpy).not.toHaveBeenCalled();
		expect(agentTestAccess(agent).sessions[session.sessionId]?.modelId).toBe("gpt-5.4-medium");

		recordSpy.mockRestore();
	});

	it("accepts /model fast variants before first prompt without starting native ACP", async () => {
		const { agent, backends } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		const restartSpy = vi.spyOn(agentTestAccess(agent), "restartBackend");

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/model gpt-5.4-medium-fast" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(backends).toHaveLength(0);
		expect(restartSpy).not.toHaveBeenCalled();
		expect(agentTestAccess(agent).sessions[session.sessionId]?.modelId).toBe(
			"gpt-5.4-medium-fast",
		);

		restartSpy.mockRestore();
	});

	it("accepts legacy /model fast syntax before first prompt without starting native ACP", async () => {
		const { agent, backends } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		const restartSpy = vi.spyOn(agentTestAccess(agent), "restartBackend");

		const response = await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "/model gpt-5.4-medium[fast=true]" }],
		});

		expect(response.stopReason).toBe("end_turn");
		expect(backends).toHaveLength(0);
		expect(restartSpy).not.toHaveBeenCalled();
		expect(agentTestAccess(agent).sessions[session.sessionId]?.modelId).toBe(
			"gpt-5.4-medium-fast",
		);

		restartSpy.mockRestore();
	});

	it("forwards permission requests in default mode", async () => {
		const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		setLegacyPromptHandler(async (_promptText, options) => {
			await options.onEvent?.({
				type: "tool_call",
				subtype: "started",
				call_id: "t1",
				tool_call: {
					shellToolCall: {
						args: { command: "pwd" },
					},
				},
			});
			await options.onEvent?.({
				type: "tool_call",
				subtype: "completed",
				call_id: "t1",
				tool_call: {
					shellToolCall: {
						args: { command: "pwd" },
						result: { rejected: { command: "pwd", reason: "need approval" } },
					},
				},
			});
			return {
				events: [],
				resultEvent: { type: "result", subtype: "success", is_error: false },
				stderr: "",
				exitCode: 0,
			};
		});

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run pwd" }],
		});

		expect(client.permissionCalls).toHaveLength(1);
		expect(client.permissionCalls[0]!.toolCall.title).toBe("pwd");
	});

	it("surfaces rejected stream-json tool calls to the client in auto-review mode", async () => {
		const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				modeId: "auto-review",
			}),
		);

		setLegacyPromptHandler(async (_promptText, options) => {
			await options.onEvent?.({
				type: "tool_call",
				subtype: "completed",
				call_id: "t1",
				tool_call: {
					shellToolCall: {
						args: { command: "rm -rf /" },
						result: { rejected: { command: "rm -rf /", reason: "blocked" } },
					},
				},
			});
			return {
				events: [],
				resultEvent: { type: "result", subtype: "success", is_error: false },
				stderr: "",
				exitCode: 0,
			};
		});

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "delete everything" }],
		});

		expect(client.permissionCalls).toHaveLength(1);
		expect(client.permissionCalls[0]!.toolCall.title).toBe("rm -rf /");
	});

	it("does not turn a transport failure into an approval retry", async () => {
		const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		setLegacyPromptHandler(async (_promptText, options) => {
			await options.onEvent?.({
				type: "tool_call",
				subtype: "completed",
				call_id: "t1",
				tool_call: {
					shellToolCall: {
						args: { command: "pwd" },
						result: { rejected: { command: "pwd", reason: "blocked" } },
					},
				},
			});
			return {
				events: [],
				resultEvent: {
					type: "result",
					subtype: "transport_error",
					is_error: true,
					result: "Error: RetriableError: WritableIterable is closed",
				},
				stderr: "Error: RetriableError: WritableIterable is closed",
				exitCode: 1,
			};
		});

		await expect(
			agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "run pwd" }],
			}),
		).rejects.toThrow(/WritableIterable is closed/);
		expect(client.permissionCalls).toHaveLength(0);
	});

	it("auto-approves permission requests in yolo mode", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);
		await agent.setSessionMode({
			sessionId: session.sessionId,
			modeId: "yolo",
		});

		backends[0]!.promptHandler = async () => {
			const response = await backends[0]!.callbacks.onRequestPermission({
				sessionId: backends[0]!.nativeSessionId!,
				options: [
					{
						optionId: "allow-always",
						kind: "allow_always",
						name: "Always allow",
					},
				],
				toolCall: {
					toolCallId: "t1",
					title: "`pwd`",
					rawInput: { command: "pwd" },
				},
			});
			expect(response.outcome.outcome).toBe("selected");
			expect(response).toMatchObject({
				outcome: {
					outcome: "selected",
					optionId: "allow-always",
				},
			});
			return { stopReason: "end_turn" };
		};

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run pwd" }],
		});

		expect(client.permissionCalls).toHaveLength(0);
	});

	it("forwards permission requests in auto-review mode instead of auto-approving", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
				modeId: "auto-review",
			}),
		);

		await startNativeBackend(agent, session.sessionId);
		const response = await backends[0]!.callbacks.onRequestPermission({
			sessionId: backends[0]!.nativeSessionId!,
			options: [
				{
					optionId: "allow-always",
					kind: "allow_always",
					name: "Always allow",
				},
			],
			toolCall: {
				toolCallId: "t1",
				title: "`pwd`",
				rawInput: { command: "pwd" },
			},
		});

		expect(response).toMatchObject({
			outcome: {
				outcome: "selected",
				optionId: "allow-always",
			},
		});
		expect(client.permissionCalls).toHaveLength(1);
	});

	it("auto-approves edit-with-diff permission requests in yolo mode", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);
		await agent.setSessionMode({
			sessionId: session.sessionId,
			modeId: "yolo",
		});

		backends[0]!.promptHandler = async () => {
			const response = await backends[0]!.callbacks.onRequestPermission({
				sessionId: backends[0]!.nativeSessionId!,
				options: [
					{
						optionId: "approved",
						kind: "allow_once",
						name: "Yes",
					},
					{
						optionId: "abort",
						kind: "reject_once",
						name: "No, provide feedback",
					},
				],
				toolCall: {
					toolCallId: "patch-1",
					kind: "edit",
					title: "Edit foo.ts",
					content: [
						{
							type: "diff",
							path: "/tmp/foo.ts",
							oldText: "a",
							newText: "b",
						},
					],
				},
			});
			expect(response).toMatchObject({
				outcome: { outcome: "selected", optionId: "approved" },
			});
			return { stopReason: "end_turn" };
		};

		await agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "change foo" }],
		});

		expect(client.permissionCalls).toHaveLength(0);
	});

	it("maps wrapper plan mode to native plan mode and emits updates", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		await agent.setSessionMode({
			sessionId: session.sessionId,
			modeId: "plan",
		});

		expect(backends[0]!.modeCalls).toContain("plan");
		expect(
			client.updates.some(
				(update) =>
					update.update?.sessionUpdate === "current_mode_update" &&
					update.update?.currentModeId === "plan",
			),
		).toBe(true);
	});

	it("normalizes native execute tool calls to text when terminal_output is unsupported", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		await backends[0]!.callbacks.onSessionUpdate({
			sessionId: backends[0]!.nativeSessionId!,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "t1",
				kind: "execute",
				title: "Terminal",
				status: "in_progress",
				rawInput: {
					command: "pwd",
				},
				content: [{ type: "terminal", terminalId: "cursor-shell-t1" }],
				_meta: {
					terminal_info: {
						terminal_id: "cursor-shell-t1",
						cwd: "/tmp",
					},
				},
			},
		});

		await backends[0]!.callbacks.onSessionUpdate({
			sessionId: backends[0]!.nativeSessionId!,
			update: {
				sessionUpdate: "tool_call_update",
				toolCallId: "t1",
				kind: "execute",
				status: "completed",
				rawOutput: "/tmp\n",
				content: [{ type: "terminal", terminalId: "cursor-shell-t1" }],
				_meta: {
					terminal_output: {
						terminal_id: "cursor-shell-t1",
						data: "/tmp\n",
					},
					terminal_exit: {
						terminal_id: "cursor-shell-t1",
						exit_code: 0,
						signal: null,
					},
				},
			},
		});

		const started = client.updates.find(
			(u) => u.update.sessionUpdate === "tool_call" && u.update.toolCallId === "t1",
		);
		if (started?.update.sessionUpdate !== "tool_call") {
			throw new Error("Expected tool_call update");
		}
		expect(started.update.title).toBe("pwd");
		expect(
			started?.update.sessionUpdate === "tool_call"
				? started.update._meta?.terminal_info
				: undefined,
		).toBeUndefined();
		expect(
			started?.update.sessionUpdate === "tool_call" ? started.update.content : undefined,
		).toEqual([
			{
				type: "content",
				content: { type: "text", text: "```sh\npwd\n```\n\nCurrent directory:\n/tmp" },
			},
		]);

		const completed = client.updates.filter(
			(u) =>
				(u.update.sessionUpdate === "tool_call" ||
					u.update.sessionUpdate === "tool_call_update") &&
				u.update.toolCallId === "t1",
		)[1];
		expect(
			completed?.update.sessionUpdate === "tool_call_update"
				? completed.update._meta?.terminal_output
				: undefined,
		).toBeUndefined();
		expect(
			completed?.update.sessionUpdate === "tool_call_update"
				? completed.update._meta?.terminal_exit
				: undefined,
		).toBeUndefined();
		expect(
			completed?.update.sessionUpdate === "tool_call_update"
				? completed.update.content
				: undefined,
		).toEqual([
			{
				type: "content",
				content: { type: "text", text: "```\n/tmp\n```" },
			},
		]);
	});

	it("still normalizes shell-like terminal updates to text even when terminal_output is supported", async () => {
		const { agent, backends, client } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: { _meta: { terminal_output: true } },
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);
		await startNativeBackend(agent, session.sessionId);

		await backends[0]!.callbacks.onSessionUpdate({
			sessionId: backends[0]!.nativeSessionId!,
			update: {
				sessionUpdate: "tool_call",
				toolCallId: "t2",
				kind: "execute",
				title: "Terminal",
				status: "in_progress",
				rawInput: {
					command: "pwd",
				},
				content: [{ type: "terminal", terminalId: "cursor-shell-t2" }],
				_meta: {
					terminal_info: {
						terminal_id: "cursor-shell-t2",
						cwd: "/tmp",
					},
				},
			},
		});

		const started = client.updates.find(
			(u) => u.update.sessionUpdate === "tool_call" && u.update.toolCallId === "t2",
		);
		expect(
			started?.update.sessionUpdate === "tool_call" ? started.update.content : undefined,
		).toEqual([
			{
				type: "content",
				content: { type: "text", text: "```sh\npwd\n```\n\nCurrent directory:\n/tmp" },
			},
		]);
		expect(started?.update?._meta?.terminal_info).toBeUndefined();
	});

	describe("prompts during a running turn", () => {
		async function startBlockedTurn(
			options: {
				clientCapabilities?: ClientCapabilities;
				steer?: (text: string) => Promise<SteerOutcome>;
				harness?: Parameters<typeof createAgentTestHarness>[0];
			} = {},
		) {
			const harness = createAgentTestHarness(options.harness);
			if (options.steer) {
				harness.setSteerHandler(options.steer);
			}
			await harness.agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: options.clientCapabilities ?? {},
				}),
			);
			const session = await harness.agent.newSession(
				newSessionRequest({ cwd: "/tmp", mcpServers: [] }),
			);

			const releases: Array<() => void> = [];
			harness.setLegacyPromptHandler(
				async () =>
					await new Promise((resolve) => {
						releases.push(() =>
							resolve({
								events: [],
								resultEvent: {
									type: "result",
									subtype: "success",
									is_error: false,
								},
								stderr: "",
								exitCode: 0,
							}),
						);
					}),
			);

			const first = harness.agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "run something" }],
			});
			while (harness.legacyPromptCalls.length === 0) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}

			const releaseNext = async () => {
				while (releases.length === 0) {
					await new Promise((resolve) => setTimeout(resolve, 0));
				}
				releases.shift()?.();
			};
			return { ...harness, session, first, releaseNext };
		}

		afterEach(() => {
			delete process.env.CURSOR_ACP_STEERING;
		});

		it("rejects a second prompt when steering is disabled", async () => {
			process.env.CURSOR_ACP_STEERING = "0";
			const { agent, session, first, releaseNext } = await startBlockedTurn();

			await expect(
				agent.prompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "second" }],
				}),
			).rejects.toThrow(/another prompt is in progress/);

			await releaseNext();
			await first;
		});

		it("steers the running turn when the runner accepts the text", async () => {
			const steered: string[] = [];
			const { agent, client, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn({
					clientCapabilities: { session: { notices: {} } },
					steer: async (text) => {
						steered.push(text);
						return "complete_delivered";
					},
				});

			const second = agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "also do this" }],
			});
			while (steered.length === 0) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
			await releaseNext();

			await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
			await expect(second).resolves.toEqual({ stopReason: "end_turn" });
			expect(steered).toEqual(["also do this"]);
			expect(legacyPromptCalls.map((call) => call.promptText)).toEqual(["run something"]);
			expect(
				client.updates.some(
					(u) =>
						u.update.sessionUpdate === "notice" &&
						u.update.title === "Message added to the running turn",
				),
			).toBe(true);
		});

		it("declares steering support in the top-level initialize _meta", async () => {
			const { agent } = createAgentTestHarness();
			const enabled = await agent.initialize(initRequest());
			process.env.CURSOR_ACP_STEERING = "0";
			const disabled = await agent.initialize(initRequest());

			expect(enabled._meta).toEqual({ steering: { supported: true } });
			expect(enabled.agentInfo?._meta).toBeUndefined();
			expect(disabled._meta).toBeUndefined();
		});

		it("injects a _session/steering message into the running turn", async () => {
			const steered: string[] = [];
			const { agent, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn({
					steer: async (text) => {
						steered.push(text);
						return "complete_delivered";
					},
				});

			await expect(
				agent.extMethod("_session/steering", {
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "also do this" }],
				}),
			).resolves.toEqual({ outcome: "injected" });

			expect(steered).toEqual(["also do this"]);
			await releaseNext();
			await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
			expect(legacyPromptCalls.map((call) => call.promptText)).toEqual(["run something"]);
		});

		it("runs a steered message that the SDK did not take as a run of the same turn", async () => {
			const { agent, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn({ steer: async () => "revert_to_followup" });

			await expect(
				agent.extMethod("_session/steering", {
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "later" }],
				}),
			).resolves.toEqual({ outcome: "injected" });
			await releaseNext();
			await releaseNext();

			await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
			expect(legacyPromptCalls.map((call) => call.promptText)).toEqual([
				"run something",
				"later",
			]);
		});

		it("gives a steered message with an image a run of its own", async () => {
			const steered: string[] = [];
			const { agent, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn({
					steer: async (text) => {
						steered.push(text);
						return "complete_delivered";
					},
				});

			await expect(
				agent.extMethod("_session/steering", {
					sessionId: session.sessionId,
					prompt: [
						{ type: "text", text: "look at this" },
						{ type: "image", data: "aGk=", mimeType: "image/png" },
					],
				}),
			).resolves.toEqual({ outcome: "injected" });
			await releaseNext();
			await releaseNext();

			await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
			expect(steered).toEqual([]);
			expect(legacyPromptCalls[1]?.promptText).toContain("look at this");
		});

		it("answers method not found for an adapter command or when no turn runs", async () => {
			const { agent, session, first, releaseNext } = await startBlockedTurn({
				steer: async () => "complete_delivered",
			});
			const steering = (text: string, meta?: Record<string, unknown>) =>
				agent.extMethod("_session/steering", {
					sessionId: session.sessionId,
					prompt: [{ type: "text", text }],
					...(meta ? { _meta: meta } : {}),
				});

			await expect(steering("/model gpt-5.2")).rejects.toMatchObject({ code: -32601 });
			await releaseNext();
			await first;
			await expect(steering("after the turn")).rejects.toMatchObject({ code: -32601 });
			await expect(
				steering("after the turn", { steering: { idleBehavior: "promptRequired" } }),
			).resolves.toEqual({ outcome: "promptRequired", reason: "noRunningTurn" });
		});

		it("rejects a steering request for an unknown session", async () => {
			const { agent } = createAgentTestHarness();
			await agent.initialize(initRequest());

			await expect(
				agent.extMethod("_session/steering", {
					sessionId: "missing",
					prompt: [{ type: "text", text: "hi" }],
				}),
			).rejects.toMatchObject({ code: -32602 });
		});

		it("joins a prompt to the running turn when the SDK cannot steer", async () => {
			const { agent, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn();

			const second = agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "second" }],
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			expect(legacyPromptCalls).toHaveLength(1);

			await releaseNext();
			await releaseNext();

			await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
			await expect(second).resolves.toEqual({ stopReason: "end_turn" });
			expect(legacyPromptCalls.map((call) => call.promptText)).toEqual([
				"run something",
				"second",
			]);
		});

		it("runs an adapter command sent during a turn as the next turn", async () => {
			const { agent, client, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn();

			const command = agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "/mode yolo" }],
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			await releaseNext();

			await expect(first).resolves.toMatchObject({ stopReason: "end_turn" });
			await expect(command).resolves.toEqual({ stopReason: "end_turn" });
			expect(legacyPromptCalls).toHaveLength(1);
			expect(
				client.updates.some(
					(u) =>
						u.update.sessionUpdate === "agent_message_chunk" &&
						u.update.content.type === "text" &&
						u.update.content.text === "Mode set to Yolo",
				),
			).toBe(true);
		});

		it("injects a steering message that arrives while the turn checks the login", async () => {
			let releaseLogin!: () => void;
			const loginChecked = new Promise<void>((resolve) => {
				releaseLogin = resolve;
			});
			const steered: string[] = [];
			const harness = createAgentTestHarness({ authStatusBlocker: loginChecked });
			harness.setSteerHandler(async (text) => {
				steered.push(text);
				return "complete_delivered";
			});
			await harness.agent.initialize(initRequest());
			const session = await harness.agent.newSession(newSessionRequest({ cwd: "/tmp" }));

			const turn = harness.agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "first" }],
			});
			await expect(
				harness.agent.extMethod("_session/steering", {
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "also this" }],
				}),
			).resolves.toEqual({ outcome: "injected" });
			releaseLogin();

			await expect(turn).resolves.toMatchObject({ stopReason: "end_turn" });
			expect(harness.legacyPromptCalls.map((call) => call.promptText)).toEqual([
				"first",
				"also this",
			]);
			expect(steered).toEqual([]);
		});

		it("saves the history of a steered turn in the order shown", async () => {
			const harness = createAgentTestHarness();
			harness.setSteerHandler(async () => "complete_delivered");
			await harness.agent.initialize(initRequest());
			const session = await harness.agent.newSession(newSessionRequest({ cwd: "/tmp" }));
			let deliver!: () => void;
			const delivered = new Promise<void>((resolve) => {
				deliver = resolve;
			});
			harness.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.(assistantText("Working on it."));
				await delivered;
				await onEvent?.(assistantText("Done, and that too."));
				return successResult();
			});

			const turn = harness.agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "do it" }],
			});
			while (!harness.client.updates.some(isAgentText("Working on it."))) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
			await harness.agent.extMethod("_session/steering", {
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "and that" }],
			});
			deliver();
			await turn;

			expect(await historyLines("/tmp", session.sessionId)).toEqual([
				"user: do it",
				"assistant: Working on it.",
				"user: and that",
				"assistant: Done, and that too.",
			]);
		});

		it("cancels the running turn of a session that is resumed again", async () => {
			const { agent, session, first, releaseNext } = await startBlockedTurn();
			const previous = getSessionState(agent, session.sessionId);

			const resumed = agent.resumeSession({
				sessionId: session.sessionId,
				cwd: "/tmp",
				mcpServers: [],
			});
			while (!previous.cancelled) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
			await releaseNext();
			await resumed;

			await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
		});

		it("cancels running turns and frees the runner before the process exits", async () => {
			const dispose = vi.fn(async () => undefined);
			const { agent, first, releaseNext } = await startBlockedTurn({ harness: { dispose } });

			const disposing = agent.dispose();
			await releaseNext();
			await disposing;

			await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
			expect(dispose).toHaveBeenCalledOnce();
		});

		it("cancels the turn and frees the Cursor agent on session/close", async () => {
			const closeChat = vi.fn(async () => undefined);
			const { agent, session, first, releaseNext } = await startBlockedTurn({
				harness: { closeChat },
			});

			const closing = agent.closeSession({ sessionId: session.sessionId });
			await releaseNext();
			await expect(closing).resolves.toEqual({});

			await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
			expect(closeChat).toHaveBeenCalledWith("legacy-chat-1");
			await expect(
				agent.prompt({
					sessionId: session.sessionId,
					prompt: [{ type: "text", text: "hi" }],
				}),
			).rejects.toThrow(/Session not found/);
			await expect(agent.cancel({ sessionId: session.sessionId })).resolves.toBeUndefined();
		});

		it("cancels queued follow-up prompts on session/cancel", async () => {
			const { agent, session, first, releaseNext, legacyPromptCalls } =
				await startBlockedTurn();

			const second = agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "second" }],
			});
			await new Promise((resolve) => setTimeout(resolve, 0));
			await agent.cancel({ sessionId: session.sessionId });
			await releaseNext();

			await expect(first).resolves.toMatchObject({ stopReason: "cancelled" });
			await expect(second).resolves.toEqual({ stopReason: "cancelled" });
			expect(legacyPromptCalls).toHaveLength(1);
		});
	});

	it("rejects model changes while a prompt is active", async () => {
		const { agent, legacyPromptCalls, setLegacyPromptHandler } = createAgentTestHarness();

		await agent.initialize(
			initRequest({
				protocolVersion: 1,
				clientCapabilities: {},
			}),
		);
		const session = await agent.newSession(
			newSessionRequest({
				cwd: "/tmp",
				mcpServers: [],
			}),
		);

		let resolvePrompt: (() => void) | undefined;
		setLegacyPromptHandler(
			async () =>
				await new Promise((resolve) => {
					resolvePrompt = () =>
						resolve({
							events: [],
							resultEvent: { type: "result", subtype: "success", is_error: false },
							stderr: "",
							exitCode: 0,
						});
				}),
		);

		const promptPromise = agent.prompt({
			sessionId: session.sessionId,
			prompt: [{ type: "text", text: "run something" }],
		});
		while (legacyPromptCalls.length === 0) {
			await new Promise((resolve) => setTimeout(resolve, 0));
		}

		await expect(
			agent.unstable_setSessionModel({
				sessionId: session.sessionId,
				modelId: "gpt-5.4-medium",
			}),
		).rejects.toThrow("Invalid params");

		resolvePrompt?.();
		await promptPromise;
	});

	it("does not replay stored history when resuming", async () => {
		const { agent, backends, client } = createAgentTestHarness();
		await recordUserMessage("/tmp/project", "session-1", "hello");
		await recordAssistantMessage("/tmp/project", "session-1", "world");
		await agent.initialize(initRequest());

		await agent.resumeSession({ sessionId: "session-1", cwd: "/tmp/project", mcpServers: [] });
		await waitForScheduledUpdates();

		expect(backends).toHaveLength(0);
		expect(
			client.updates.filter(
				(u) =>
					u.update.sessionUpdate === "user_message_chunk" ||
					u.update.sessionUpdate === "agent_message_chunk",
			),
		).toEqual([]);
		expect(client.updates.map((u) => u.update.sessionUpdate)).toContain(
			"available_commands_update",
		);
	});

	it("replays stored history before it answers session/load", async () => {
		const { agent, client } = createAgentTestHarness();
		await recordUserMessage("/tmp/project", "session-1", "hello");
		await recordAssistantMessage("/tmp/project", "session-1", "world", ["step-1", "step-2"]);
		await agent.initialize(initRequest());

		await agent.loadSession({ sessionId: "session-1", cwd: "/tmp/project", mcpServers: [] });
		const beforeResponse = client.updates.map((u) => u.update);
		await waitForScheduledUpdates();

		expect(beforeResponse).toEqual([
			{ sessionUpdate: "user_message_chunk", content: { type: "text", text: "hello" } },
			{
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "world" },
				messageId: "step-2",
			},
		]);
		expect(client.updates.slice(2).map((u) => u.update.sessionUpdate)).toContain(
			"available_commands_update",
		);
	});

	describe("saved Cursor agents", () => {
		let tempRoot: string;
		const noticeCapabilities = { session: { notices: {} } } as ClientCapabilities;

		beforeEach(async () => {
			tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-agent-fork-"));
			process.env.CURSOR_ACP_CONFIG_DIR = tempRoot;
		});

		afterEach(async () => {
			delete process.env.CURSOR_ACP_CONFIG_DIR;
			await rm(tempRoot, { recursive: true, force: true });
		});

		async function seedSourceSession() {
			await recordSessionMeta("/tmp/source", "source", {
				backendSessionId: "agent-source",
				modeId: "yolo",
				modelId: "gpt-5.2",
			});
			await recordUserMessage("/tmp/source", "source", "What is 2+2?");
			await recordAssistantMessage("/tmp/source", "source", "4");
		}

		function noticeTitles(updates: SessionNotification[], sessionId: string): string[] {
			return updates
				.filter((u) => u.sessionId === sessionId && u.update.sessionUpdate === "notice")
				.map((u) => (u.update as { title: string }).title);
		}

		it("resumes the saved Cursor agent of a stored session", async () => {
			await seedSourceSession();
			const { agent, legacyPromptCalls } = createAgentTestHarness();
			await agent.initialize(initRequest());

			await agent.resumeSession({ sessionId: "source", cwd: "/tmp/source", mcpServers: [] });
			await agent.prompt({ sessionId: "source", prompt: [{ type: "text", text: "next" }] });

			expect(legacyPromptCalls[0]).toMatchObject({
				promptText: "next",
				backendSessionId: "agent-source",
			});
		});

		it("continues the same Cursor agent after an adapter restart", async () => {
			const first = createAgentTestHarness();
			await first.agent.initialize(initRequest());
			const created = await first.agent.newSession(
				newSessionRequest({ cwd: "/tmp/project" }),
			);
			first.setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.({ type: "system", subtype: "init", session_id: "agent-original" });
				return {
					events: [],
					resultEvent: { type: "result", subtype: "success", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			});
			await first.agent.prompt({
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "make a plan" }],
			});

			for (const method of ["resumeSession", "loadSession"] as const) {
				const restarted = createAgentTestHarness();
				await restarted.agent.initialize(initRequest());
				await restarted.agent[method]({
					sessionId: created.sessionId,
					cwd: "/tmp/project",
					mcpServers: [],
				});
				await restarted.agent.prompt({
					sessionId: created.sessionId,
					prompt: [{ type: "text", text: "implement it" }],
				});

				expect(restarted.legacyPromptCalls[0], method).toMatchObject({
					promptText: "implement it",
					backendSessionId: "agent-original",
				});
			}
		});

		it("forks the Cursor agent, history, and settings into a new session", async () => {
			await seedSourceSession();
			const forkChat = vi.fn(async () => "agent-fork");
			const { agent, client, legacyPromptCalls } = createAgentTestHarness({ forkChat });
			await agent.initialize(initRequest({ clientCapabilities: noticeCapabilities }));

			const forked = await agent.unstable_forkSession({
				sessionId: "source",
				cwd: "/tmp/fork",
				mcpServers: [],
			});
			await waitForScheduledUpdates();

			expect(forked.sessionId).not.toBe("source");
			expect(forkChat).toHaveBeenCalledWith({
				backendSessionId: "agent-source",
				sourceWorkspace: "/tmp/source",
				workspace: "/tmp/fork",
			});
			expect(forked.modes?.currentModeId).toBe("yolo");
			expect(forked.configOptions?.find((option) => option.id === "model")).toMatchObject({
				currentValue: "gpt-5.2",
			});
			const forkUpdates = client.updates.filter((u) => u.sessionId === forked.sessionId);
			expect(forkUpdates.map((u) => u.update.sessionUpdate)).toEqual([
				"available_commands_update",
			]);
			expect(await historyLines("/tmp/fork", forked.sessionId)).toEqual([
				"user: What is 2+2?",
				"assistant: 4",
			]);
			expect(noticeTitles(client.updates, forked.sessionId)).toEqual([]);
			expect(
				await readSessionMeta(sessionFilePath("/tmp/fork", forked.sessionId)),
			).toMatchObject({ backendSessionId: "agent-fork", modeId: "yolo" });

			await agent.prompt({
				sessionId: forked.sessionId,
				prompt: [{ type: "text", text: "and 3+3?" }],
			});
			expect(legacyPromptCalls[0]).toMatchObject({
				promptText: "and 3+3?",
				backendSessionId: "agent-fork",
			});
		});

		it("sends the visible history once when the Cursor agent cannot be copied", async () => {
			await seedSourceSession();
			const forkChat = vi.fn(async () => {
				throw new Error("store locked");
			});
			const { agent, client, legacyPromptCalls, setLegacyPromptHandler } =
				createAgentTestHarness({ forkChat });
			await agent.initialize(initRequest({ clientCapabilities: noticeCapabilities }));

			const forked = await agent.unstable_forkSession({
				sessionId: "source",
				cwd: "/tmp/source",
			});
			await waitForScheduledUpdates();
			expect(noticeTitles(client.updates, forked.sessionId)).toEqual([
				"Cursor context not copied",
			]);

			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.({ type: "system", subtype: "init", session_id: "agent-new" });
				await onEvent?.({
					type: "assistant",
					message: { content: [{ type: "text", text: "6" }] },
				});
				return {
					events: [],
					resultEvent: { type: "result", subtype: "success", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			});
			await agent.prompt({
				sessionId: forked.sessionId,
				prompt: [{ type: "text", text: "and 3+3?" }],
			});
			await agent.prompt({
				sessionId: forked.sessionId,
				prompt: [{ type: "text", text: "and 4+4?" }],
			});

			expect(legacyPromptCalls[0]!.backendSessionId).toBe("legacy-chat-1");
			expect(legacyPromptCalls[0]!.promptText).toContain(
				"<earlier_conversation>\nUser:\nWhat is 2+2?\n\nAssistant:\n4\n",
			);
			expect(legacyPromptCalls[0]!.promptText.endsWith("New message:\nand 3+3?")).toBe(true);
			expect(legacyPromptCalls[1]!.promptText).toBe("and 4+4?");
		});

		it("gives each reply a message id that Air can fork at", async () => {
			const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();
			await agent.initialize(initRequest());
			const session = await agent.newSession(newSessionRequest({ cwd: "/tmp/project" }));
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				for (const text of ["Hello", " there"]) {
					await onEvent?.({
						type: "assistant",
						message: { content: [{ type: "text", text }] },
					});
				}
				return {
					events: [],
					resultEvent: { type: "result", subtype: "success", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			});
			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hi" }],
			});
			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hi" }],
			});

			const messageIds = client.updates
				.filter((u) => u.update.sessionUpdate === "agent_message_chunk")
				.map((u) => (u.update as { messageId?: string }).messageId);
			expect(messageIds).toHaveLength(4);
			expect(messageIds[0]).toEqual(expect.any(String));
			expect(messageIds[1]).toBe(messageIds[0]);
			expect(messageIds[2]).not.toBe(messageIds[0]);
			expect(messageIds[3]).toBe(messageIds[2]);

			const filePath = sessionFilePath("/tmp/project", session.sessionId);
			expect(await findHistoryForkPoint(filePath, session.sessionId, messageIds[0]!)).toEqual(
				{
					messageCount: 2,
					latest: false,
				},
			);
		});

		it("gives each step of a reply its own message id, so clients keep the order", async () => {
			const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();
			await agent.initialize(initRequest());
			const session = await agent.newSession(newSessionRequest({ cwd: "/tmp/project" }));
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.(thinkingText("Plan"));
				await onEvent?.(assistantText("I will list the files."));
				await onEvent?.(shellToolCall("call-1", "started"));
				await onEvent?.(shellToolCall("call-1", "completed"));
				await onEvent?.(thinkingText("Read"));
				await onEvent?.(assistantText("There is "));
				await onEvent?.(assistantText("one file."));
				await onEvent?.(thinkingText("Check"));
				await onEvent?.(assistantText("Done."));
				return successResult();
			});
			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "list" }],
			});

			const chunks = chunkMessageIds(client.updates);
			expect(chunks.map(([kind, text]) => `${kind}: ${text}`)).toEqual([
				"agent_thought_chunk: Plan",
				"agent_message_chunk: I will list the files.",
				"agent_thought_chunk: Read",
				"agent_message_chunk: There is ",
				"agent_message_chunk: one file.",
				"agent_thought_chunk: Check",
				"agent_message_chunk: Done.",
			]);
			const ids = chunks.map(([, , id]) => id);
			expect(new Set(ids).size).toBe(3);
			// A step is the thought and text before a tool call.
			expect(ids[1]).toBe(ids[0]);
			// The tool call starts a new step.
			expect(ids[2]).not.toBe(ids[1]);
			expect([ids[3], ids[4]]).toEqual([ids[2], ids[2]]);
			// A thought after text starts a new step too.
			expect(ids[5]).not.toBe(ids[4]);
			expect(ids[6]).toBe(ids[5]);

			expect(await historyLines("/tmp/project", session.sessionId)).toEqual([
				"user: list",
				"assistant: I will list the files.\n\nThere is one file.\n\nDone.",
			]);
			const filePath = sessionFilePath("/tmp/project", session.sessionId);
			for (const id of [ids[1]!, ids[4]!, ids[6]!]) {
				expect(await findHistoryForkPoint(filePath, session.sessionId, id)).toEqual({
					messageCount: 2,
					latest: true,
				});
			}
		});

		it("saves the reply of a cancelled turn", async () => {
			const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();
			await agent.initialize(initRequest());
			const session = await agent.newSession(newSessionRequest({ cwd: "/tmp/project" }));
			let release!: () => void;
			const released = new Promise<void>((resolve) => {
				release = resolve;
			});
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.(assistantText("Half of the answer"));
				await released;
				return {
					events: [],
					resultEvent: { type: "result", subtype: "cancelled", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			});

			const turn = agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "go" }],
			});
			while (!client.updates.some(isAgentText("Half of the answer"))) {
				await new Promise((resolve) => setTimeout(resolve, 0));
			}
			await agent.cancel({ sessionId: session.sessionId });
			release();

			await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
			expect(await historyLines("/tmp/project", session.sessionId)).toEqual([
				"user: go",
				"assistant: Half of the answer",
			]);
		});

		function airFork(messageId: string) {
			return { jetbrains: { air: { fork: { version: 1, messageId } } } };
		}

		async function seedTwoTurnSession() {
			await seedSourceSession();
			await recordUserMessage("/tmp/source", "source", "And 3+3?");
			await recordAssistantMessage("/tmp/source", "source", "6", "reply-2");
		}

		it("forks at an earlier Air turn with only the history up to that turn", async () => {
			await seedTwoTurnSession();
			const forkChat = vi.fn(async () => "agent-fork");
			const { agent, client, legacyPromptCalls } = createAgentTestHarness({ forkChat });
			await agent.initialize(initRequest({ clientCapabilities: noticeCapabilities }));

			const forked = await agent.unstable_forkSession({
				sessionId: "source",
				cwd: "/tmp/fork",
				_meta: airFork("history-1:segment:0"),
			});
			await waitForScheduledUpdates();

			expect(forkChat).not.toHaveBeenCalled();
			expect(await historyLines("/tmp/fork", forked.sessionId)).toEqual([
				"user: What is 2+2?",
				"assistant: 4",
			]);
			expect(noticeTitles(client.updates, forked.sessionId)).toEqual([
				"Cursor context not copied",
			]);

			await agent.prompt({
				sessionId: forked.sessionId,
				prompt: [{ type: "text", text: "and 5+5?" }],
			});
			expect(legacyPromptCalls[0]!.promptText).toContain("Assistant:\n4\n");
			expect(legacyPromptCalls[0]!.promptText).not.toContain("3+3");
		});

		it("copies the Cursor agent when Air forks at the last turn", async () => {
			await seedTwoTurnSession();
			const forkChat = vi.fn(async () => "agent-fork");
			const { agent } = createAgentTestHarness({ forkChat });
			await agent.initialize(initRequest());

			const forked = await agent.unstable_forkSession({
				sessionId: "source",
				cwd: "/tmp/fork",
				_meta: airFork("reply-2"),
			});

			expect(forkChat).toHaveBeenCalledOnce();
			expect(
				await readSessionMeta(sessionFilePath("/tmp/fork", forked.sessionId)),
			).toMatchObject({ backendSessionId: "agent-fork" });
		});

		it("rejects an Air fork at a message that the session does not have", async () => {
			await seedTwoTurnSession();
			const { agent } = createAgentTestHarness({ forkChat: vi.fn() });
			await agent.initialize(initRequest());

			await expect(
				agent.unstable_forkSession({
					sessionId: "source",
					cwd: "/tmp/fork",
					_meta: airFork("unknown"),
				}),
			).rejects.toThrow("Invalid params");
		});

		function costUpdates(updates: SessionNotification[], sessionId: string) {
			return updates
				.filter(
					(u) => u.sessionId === sessionId && u.update.sessionUpdate === "usage_update",
				)
				.map((u) => u.update);
		}

		async function waitForCostRefresh(agent: CursorAcpAgent, sessionId: string) {
			await agentTestAccess(agent).sessions[sessionId]?.costRefresh;
			await waitForScheduledUpdates();
		}

		it("sends the summed cost of every Cursor agent of a resumed session", async () => {
			await seedSourceSession();
			await recordSessionMeta("/tmp/source", "source", { backendSessionId: "agent-second" });
			const costs: Record<string, { chargedCents: number; rawCostCents: number }> = {
				"agent-source": { chargedCents: 100, rawCostCents: 300 },
				"agent-second": { chargedCents: 25, rawCostCents: 50 },
			};
			const getChatCost = vi.fn(async (chatId: string) => costs[chatId]);
			const { agent, client } = createAgentTestHarness({ getChatCost });
			await agent.initialize(initRequest());

			await agent.resumeSession({ sessionId: "source", cwd: "/tmp/source", mcpServers: [] });
			await waitForCostRefresh(agent, "source");

			expect(costUpdates(client.updates, "source")).toEqual([
				{
					sessionUpdate: "usage_update",
					used: 0,
					size: 0,
					cost: { amount: 1.25, currency: "USD", _meta: { rawCostUsd: 3.5 } },
				},
			]);

			costs["agent-second"] = { chargedCents: 75, rawCostCents: 150 };
			await agent.prompt({ sessionId: "source", prompt: [{ type: "text", text: "more" }] });
			await waitForCostRefresh(agent, "source");

			const updates = costUpdates(client.updates, "source");
			expect(updates[updates.length - 1]).toMatchObject({
				cost: { amount: 1.75, currency: "USD", _meta: { rawCostUsd: 4.5 } },
			});
			// The cost of the earlier agent is final, so the adapter reads it only once.
			expect(getChatCost.mock.calls.filter(([id]) => id === "agent-source")).toHaveLength(1);
			expect(getChatCost.mock.calls.filter(([id]) => id === "agent-second")).toHaveLength(2);
		});

		it("sends no cost update when Cursor reports no cost", async () => {
			await seedSourceSession();
			const getChatCost = vi.fn(async () => undefined);
			const { agent, client } = createAgentTestHarness({ getChatCost });
			await agent.initialize(initRequest());

			await agent.resumeSession({ sessionId: "source", cwd: "/tmp/source", mcpServers: [] });
			await agent.prompt({ sessionId: "source", prompt: [{ type: "text", text: "more" }] });
			await waitForCostRefresh(agent, "source");

			expect(getChatCost).toHaveBeenCalled();
			expect(costUpdates(client.updates, "source")).toEqual([]);
		});

		it("rejects a fork of an unknown session", async () => {
			const { agent } = createAgentTestHarness({ forkChat: vi.fn() });
			await agent.initialize(initRequest());

			await expect(
				agent.unstable_forkSession({ sessionId: "missing", cwd: "/tmp" }),
			).rejects.toThrow("Invalid params");
		});

		it("tells the client when the saved Cursor agent was not found", async () => {
			const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();
			await agent.initialize(initRequest({ clientCapabilities: noticeCapabilities }));
			const session = await agent.newSession(newSessionRequest());
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.({
					type: "system",
					subtype: "init",
					session_id: "agent-new",
					missing_session_id: "agent-gone",
				});
				return {
					events: [],
					resultEvent: { type: "result", subtype: "success", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			});

			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "hello" }],
			});

			expect(noticeTitles(client.updates, session.sessionId)).toContain(
				"Cursor session not restored",
			);
		});
	});

	it("sends notices only to clients that advertise session notices", async () => {
		for (const notices of [undefined, {}]) {
			const { agent, client } = createAgentTestHarness();
			await agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: notices ? { session: { notices } } : {},
				}),
			);
			await agent.loadSession({ sessionId: "missing", cwd: "/tmp", mcpServers: [] });
			await waitForScheduledUpdates();

			const notice = client.updates.find((u) => u.update.sessionUpdate === "notice");
			if (notices) {
				expect(notice?.update).toMatchObject({
					sessionUpdate: "notice",
					severity: "warning",
					title: "Saved session not found",
				});
			} else {
				expect(notice).toBeUndefined();
			}
		}
	});

	it("reports Cursor task tool calls as subagents when the client supports them", async () => {
		for (const subagents of [undefined, {}]) {
			const { agent, client, setLegacyPromptHandler } = createAgentTestHarness();
			await agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: subagents ? { subagents } : {},
				}),
			);
			const session = await agent.newSession(newSessionRequest({ cwd: "/tmp" }));
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.({
					type: "tool_call",
					subtype: "started",
					call_id: "task-1",
					tool_call: {
						taskToolCall: { args: { description: "Explore", prompt: "Look" } },
					},
				});
				await onEvent?.({
					type: "tool_call",
					subtype: "completed",
					call_id: "task-1",
					tool_call: {
						taskToolCall: { args: {}, result: { success: { text: "Found it" } } },
					},
				});
				return {
					events: [],
					resultEvent: { type: "result", subtype: "success", is_error: false },
					stderr: "",
					exitCode: 0,
				};
			});

			await agent.prompt({
				sessionId: session.sessionId,
				prompt: [{ type: "text", text: "delegate" }],
			});

			const subagentUpdates = client.updates
				.map((u) => u.update)
				.filter((update) => update.sessionUpdate === "subagent_update");
			if (subagents) {
				expect(subagentUpdates.map((update) => update.state)).toEqual([
					{ state: "running" },
					{ state: "idle", stopReason: "end_turn" },
				]);
				expect(client.updates.some((u) => u.update.sessionUpdate === "tool_call")).toBe(
					true,
				);
			} else {
				expect(subagentUpdates).toEqual([]);
			}
		}
	});

	describe("Cursor run failures", () => {
		const rateLimited = {
			events: [],
			resultEvent: {
				type: "result",
				subtype: "error",
				is_error: true,
				result: "[resource_exhausted] Error",
				error_code: "resource_exhausted",
			},
			stderr: "[resource_exhausted] Error",
			exitCode: 1,
		};
		const succeeded = {
			events: [],
			resultEvent: { type: "result", subtype: "success", is_error: false },
			stderr: "",
			exitCode: 0,
		};
		const toolCall = {
			type: "tool_call",
			subtype: "completed",
			call_id: "t1",
			tool_call: {
				editToolCall: { args: { path: "/tmp/a.ts" }, result: { success: {} } },
			},
		};

		async function startSession(promptRetryDelaysMs: number[]) {
			const harness = createAgentTestHarness({ promptRetryDelaysMs });
			await harness.agent.initialize(
				initRequest({
					protocolVersion: 1,
					clientCapabilities: { session: { notices: {} } },
				}),
			);
			const session = await harness.agent.newSession(newSessionRequest({ cwd: "/tmp" }));
			return { ...harness, sessionId: session.sessionId };
		}

		function notices(client: FakeClient) {
			return client.updates
				.map((u) => u.update)
				.filter((update) => update.sessionUpdate === "notice");
		}

		it("retries a rate-limited run and resends the prompt when no tool ran", async () => {
			const { agent, client, legacyPromptCalls, setLegacyPromptHandler, sessionId } =
				await startSession([0, 0, 0]);
			let attempts = 0;
			setLegacyPromptHandler(async () => (++attempts <= 2 ? rateLimited : succeeded));

			const response = await agent.prompt({
				sessionId,
				prompt: [{ type: "text", text: "fix the bug" }],
			});

			expect(response.stopReason).toBe("end_turn");
			expect(legacyPromptCalls.map((call) => call.promptText)).toEqual([
				"fix the bug",
				"fix the bug",
				"fix the bug",
			]);
			expect(notices(client)).toEqual([
				expect.objectContaining({
					severity: "warning",
					title: "Cursor rate limit hit",
					description: expect.stringContaining("up to 3 times"),
				}),
			]);
		});

		it("asks the model to continue once a failed attempt has run tools", async () => {
			const { agent, legacyPromptCalls, setLegacyPromptHandler, sessionId } =
				await startSession([0]);
			let attempts = 0;
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				if (++attempts > 1) return succeeded;
				await onEvent?.(toolCall);
				return rateLimited;
			});

			await agent.prompt({ sessionId, prompt: [{ type: "text", text: "fix the bug" }] });

			expect(legacyPromptCalls).toHaveLength(2);
			expect(legacyPromptCalls[1]!.promptText).toContain("check the current state");
			expect(legacyPromptCalls[1]!.promptText).toMatch(/fix the bug$/);
		});

		it("explains the failure once retries run out", async () => {
			const { agent, client, legacyPromptCalls, setLegacyPromptHandler, sessionId } =
				await startSession([0]);
			setLegacyPromptHandler(async (_prompt, { onEvent }) => {
				await onEvent?.(toolCall);
				return rateLimited;
			});

			const failure = agent.prompt({
				sessionId,
				prompt: [{ type: "text", text: "fix the bug" }],
			});

			await expect(failure).rejects.toMatchObject({
				message: expect.stringContaining("Cursor rate limit reached"),
				data: { kind: "rate_limit", code: "resource_exhausted", retries: 1 },
			});
			expect(legacyPromptCalls).toHaveLength(2);
			expect(notices(client).slice(-1)[0]).toMatchObject({
				severity: "error",
				title: "Cursor rate limit reached",
				description: expect.stringContaining("Send “continue”"),
			});
		});

		it("does not retry a plan usage limit", async () => {
			const { agent, legacyPromptCalls, setLegacyPromptHandler, sessionId } =
				await startSession([0, 0]);
			setLegacyPromptHandler(async () => ({
				...rateLimited,
				resultEvent: {
					...rateLimited.resultEvent,
					result: "You've hit your usage limit",
					error_code: "PRO_USER_USAGE_LIMIT",
				},
			}));

			await expect(
				agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] }),
			).rejects.toMatchObject({
				message: expect.stringContaining("Cursor usage limit reached"),
				data: { kind: "usage_limit", retries: 0 },
			});
			expect(legacyPromptCalls).toHaveLength(1);
		});

		it("stops waiting to retry when the prompt is cancelled", async () => {
			const { agent, client, legacyPromptCalls, setLegacyPromptHandler, sessionId } =
				await startSession([60_000]);
			setLegacyPromptHandler(async () => rateLimited);

			const turn = agent.prompt({ sessionId, prompt: [{ type: "text", text: "hi" }] });
			await vi.waitFor(() => expect(notices(client)).toHaveLength(1));
			await agent.cancel({ sessionId });

			await expect(turn).resolves.toMatchObject({ stopReason: "cancelled" });
			expect(legacyPromptCalls).toHaveLength(1);
		});
	});
});
