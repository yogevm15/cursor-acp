import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type {
	AuthStatusUpdateNotification,
	ClientCapabilities,
	CompleteElicitationNotification,
	CreateElicitationRequest,
	CreateElicitationResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import { afterEach, beforeEach, vi } from "vitest";
import type { CursorAuthClient } from "../auth.js";
import { CursorAcpAgent } from "../cursor-acp-agent.js";
import type { CursorAcpClient } from "../cursor-acp-client.js";
import type {
	CursorRunner,
	CursorStreamEvent,
	RunPromptOptions,
	SteerOutcome,
} from "../cursor-runner.js";
import type { CursorModelDescriptor } from "../model-types.js";
import { sessionFilePath } from "../session-storage.js";
import {
	initRequest,
	newSessionRequest,
	noopLogger,
	type LegacyPromptHandler,
	type TestCliRunner,
} from "./test-support.js";

type OptionalRunnerMethods = Partial<Omit<CursorRunner, "startPrompt">>;

/** Gives each test of the file its own session directory. */
export function useTempConfigDir(): void {
	const original = process.env.CURSOR_ACP_CONFIG_DIR;
	let configDir: string;

	beforeEach(async () => {
		configDir = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-agent-config-"));
		process.env.CURSOR_ACP_CONFIG_DIR = configDir;
	});

	afterEach(async () => {
		if (original === undefined) {
			delete process.env.CURSOR_ACP_CONFIG_DIR;
		} else {
			process.env.CURSOR_ACP_CONFIG_DIR = original;
		}
		await rm(configDir, { recursive: true, force: true });
	});
}

export class FakeClient implements CursorAcpClient {
	updates: SessionNotification[] = [];
	authStatusUpdates: AuthStatusUpdateNotification[] = [];
	permissionCalls: RequestPermissionRequest[] = [];
	elicitations: CreateElicitationRequest[] = [];
	completedElicitations: string[] = [];
	elicitationAction = "accept";
	extMethodCalls: { method: string; params: Record<string, unknown> }[] = [];
	extNotificationCalls: { method: string; params: Record<string, unknown> }[] = [];
	extMethodResponses: Record<string, Record<string, unknown>> = {};
	/** The answer to permission requests; by default the first option that allows. */
	permissionOutcome?: RequestPermissionResponse["outcome"];

	async sessionUpdate(params: SessionNotification): Promise<void> {
		this.updates.push(params);
	}

	async authStatusUpdate(params: AuthStatusUpdateNotification): Promise<void> {
		this.authStatusUpdates.push(params);
	}

	async requestPermission(
		params: RequestPermissionRequest,
		_signal?: AbortSignal,
	): Promise<RequestPermissionResponse> {
		this.permissionCalls.push(params);
		if (this.permissionOutcome) {
			return { outcome: this.permissionOutcome };
		}
		const allowOption = params.options.find((option) => option.kind.startsWith("allow"));
		return {
			outcome: {
				outcome: "selected",
				optionId: allowOption?.optionId ?? params.options[0]?.optionId ?? "allow-once",
			},
		};
	}

	async createElicitation(
		params: CreateElicitationRequest,
		_signal?: AbortSignal,
	): Promise<CreateElicitationResponse> {
		this.elicitations.push(params);
		return { action: this.elicitationAction };
	}

	async completeElicitation(params: CompleteElicitationNotification): Promise<void> {
		this.completedElicitations.push(params.elicitationId);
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

export function createAgentTestHarness(
	options: {
		models?: CursorModelDescriptor[];
		promptRetryDelaysMs?: number[];
		/** The login check waits for this promise. */
		authStatusBlocker?: Promise<void>;
		auth?: Partial<CursorAuthClient>;
	} & OptionalRunnerMethods = {},
) {
	const { models, promptRetryDelaysMs, authStatusBlocker, auth, ...runnerMethods } = options;
	const client = new FakeClient();
	let legacyPromptHandler: LegacyPromptHandler | undefined;
	let steerHandler: ((text: string) => Promise<SteerOutcome>) | undefined;
	const cancelRun = vi.fn<() => void>();
	const legacyPromptCalls: {
		promptText: string;
		resumeTurn?: boolean;
		backendSessionId?: string;
		reviewPolicy?: RunPromptOptions["reviewPolicy"];
		modelId?: string;
		modelCatalog?: CursorModelDescriptor[];
		thinkingLevel?: string;
		fastValue?: string;
		contextValue?: string;
	}[] = [];

	const runner: TestCliRunner = {
		async createChat() {
			return "legacy-chat-1";
		},
		async listModels() {
			return (
				models ?? [
					{ modelId: "auto", name: "Auto", current: true },
					{ modelId: "gpt-5.4-medium", name: "GPT-5.4" },
					{ modelId: "gpt-5.4-medium-fast", name: "GPT-5.4 Fast" },
					{ modelId: "gpt-5.2", name: "GPT-5.2" },
					{ modelId: "claude-4.5-opus-high", name: "Opus 4.5" },
				]
			);
		},
		...runnerMethods,
		startPrompt(options: RunPromptOptions) {
			legacyPromptCalls.push({
				promptText: options.prompt,
				resumeTurn: options.resumeTurn,
				backendSessionId: options.backendSessionId,
				reviewPolicy: options.reviewPolicy,
				modelId: options.modelId,
				modelCatalog: options.modelCatalog,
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
						onToolApproval: options.onToolApproval,
						onMcpElicitation: options.onMcpElicitation,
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
				cancel: cancelRun,
				...(steerHandler ? { steer: steerHandler } : {}),
			};
		},
	};

	const agent = new CursorAcpAgent(client, {
		auth: {
			async status() {
				await authStatusBlocker;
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
			...auth,
		},
		runner,
		logger: noopLogger,
		promptRetryDelaysMs: promptRetryDelaysMs ?? [],
		costRefreshDelaysMs: [0],
	});

	return {
		agent,
		client,
		runner,
		legacyPromptCalls,
		cancelRun,
		setLegacyPromptHandler(handler: LegacyPromptHandler) {
			legacyPromptHandler = handler;
		},
		setSteerHandler(handler: (text: string) => Promise<SteerOutcome>) {
			steerHandler = handler;
		},
	};
}

/** A harness with one open session, for a client that shows notices. */
export async function startSession(
	options: Parameters<typeof createAgentTestHarness>[0] = {},
	request: { cwd?: string; modeId?: string } = {},
	clientCapabilities: ClientCapabilities = {},
) {
	const harness = createAgentTestHarness(options);
	await harness.agent.initialize(
		initRequest({ clientCapabilities: { session: { notices: {} }, ...clientCapabilities } }),
	);
	const { sessionId } = await harness.agent.newSession(newSessionRequest(request));
	return {
		...harness,
		sessionId,
		prompt: async (text: string) =>
			await harness.agent.prompt({ sessionId, prompt: [{ type: "text", text }] }),
		steer: async (text: string) =>
			await harness.agent.extMethod("_session/steering", {
				sessionId,
				prompt: [{ type: "text", text }],
			}),
	};
}

export async function waitForScheduledUpdates(): Promise<void> {
	await new Promise((resolve) => setTimeout(resolve, 0));
}

/** Runs `work` while waits of a second or more end at once. */
export async function withoutLongWaits<T>(work: () => Promise<T>): Promise<T> {
	const { setTimeout } = globalThis;
	const timers = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementation(((run: () => void, delayMs = 0) =>
			setTimeout(run, delayMs < 1_000 ? delayMs : 0)) as typeof setTimeout);
	try {
		return await work();
	} finally {
		timers.mockRestore();
	}
}

/** A promise that the test settles. */
export function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((settle) => {
		resolve = settle;
	});
	return { promise, resolve };
}

export function assistantText(text: string): CursorStreamEvent {
	return { type: "assistant", message: { content: [{ type: "text", text }] } };
}

export function thinkingText(text: string): CursorStreamEvent {
	return { type: "thinking", subtype: "delta", text };
}

export function shellToolCall(callId: string, subtype: "started" | "completed"): CursorStreamEvent {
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

export function successResult() {
	return {
		events: [],
		resultEvent: { type: "result", subtype: "success", is_error: false },
		stderr: "",
		exitCode: 0,
	};
}

export function isAgentText(text: string): (notification: SessionNotification) => boolean {
	return (notification) =>
		notification.update.sessionUpdate === "agent_message_chunk" &&
		notification.update.content.type === "text" &&
		notification.update.content.text === text;
}

/** A shell call that the CLI refused. */
export function rejectedToolCall(callId: string): CursorStreamEvent {
	return {
		type: "tool_call",
		subtype: "completed",
		call_id: callId,
		tool_call: {
			shellToolCall: {
				args: { command: "rm a.txt" },
				result: { rejected: { command: "rm a.txt", reason: "blocked" } },
			},
		},
	};
}

export function usage(totalTokens: number): CursorStreamEvent {
	return {
		type: "usage",
		usage: {
			inputTokens: totalTokens - 10,
			outputTokens: 10,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		},
	};
}

export function failedResult(errorCode: string, message = "Cursor failed") {
	return {
		events: [],
		resultEvent: {
			type: "result",
			subtype: "error",
			is_error: true,
			result: message,
			error_code: errorCode,
		},
		stderr: message,
		exitCode: 1,
	};
}

/** The kinds of the updates that went to one session. */
export function updateKinds(updates: SessionNotification[], sessionId: string): string[] {
	return updates
		.filter((notification) => notification.sessionId === sessionId)
		.map(({ update }) => update.sessionUpdate);
}

export function notices(updates: SessionNotification[]) {
	return updates
		.map(({ update }) => update)
		.filter((update) => update.sessionUpdate === "notice");
}

/** The ACP `messageId` of each text and thought chunk, as `kind:text:id`. */
export function chunkMessageIds(updates: SessionNotification[]): Array<[string, string, string]> {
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
export async function historyLines(cwd: string, sessionId: string): Promise<string[]> {
	const content = await readFile(sessionFilePath(cwd, sessionId), "utf8");
	return content
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line) as { type: string; message?: { content: string } })
		.filter((entry) => entry.type === "user" || entry.type === "assistant")
		.map((entry) => `${entry.type}: ${entry.message?.content ?? ""}`);
}
