import type { McpElicitationHandler, ToolApprovalHandler } from "@cursor/sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
	CursorStreamEvent,
	RunPromptOptions,
	ToolApprovalDecision,
	ToolApprovalRequest,
} from "../cursor-runner.js";
import type { ForkableLocalAgentStore } from "../cursor-sdk-fork.js";
import { CursorSdkRunner } from "../cursor-sdk-runner.js";
import { withoutLongWaits } from "./agent-test-harness.js";

const sdkMocks = vi.hoisted(() => ({
	agentCreate: vi.fn(),
	agentResume: vi.fn(),
	agentGetUsage: vi.fn(),
	agentDelete: vi.fn(),
	agentDisposeLocalStores: vi.fn(),
	modelList: vi.fn(),
}));

const logger = { log() {}, error() {} };

vi.mock("@cursor/sdk", () => ({
	Agent: {
		create: sdkMocks.agentCreate,
		resume: sdkMocks.agentResume,
		getUsage: sdkMocks.agentGetUsage,
		delete: sdkMocks.agentDelete,
		disposeLocalStores: sdkMocks.agentDisposeLocalStores,
	},
	Cursor: { models: { list: sdkMocks.modelList } },
}));

function sdkRun(messages: unknown[] = []) {
	return {
		cancel: vi.fn(async () => undefined),
		async *stream() {
			for (const message of messages) yield message;
		},
		wait: vi.fn(async () => ({ status: "finished", result: "done" })),
	};
}

function sdkAgent(agentId: string, messages: unknown[] = []) {
	return {
		agentId,
		close: vi.fn(),
		send: vi.fn(async () => sdkRun(messages)),
	};
}

/** A `tool_call` message of the SDK; a running shell call unless the fields say otherwise. */
function toolCall(fields: Record<string, unknown> = {}) {
	return {
		type: "tool_call",
		agent_id: "agent-real",
		run_id: "run-1",
		call_id: "call-1",
		name: "shell",
		args: { command: "ls" },
		status: "running",
		...fields,
	};
}

function assistantText(text: string) {
	return {
		type: "assistant",
		agent_id: "agent-real",
		run_id: "run-1",
		message: { role: "assistant", content: [{ type: "text", text }] },
	};
}

/** A promise with its resolve function, to control the order of the steps in a test. */
function deferred<T = void>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((resolvePromise) => {
		resolve = resolvePromise;
	});
	return { promise, resolve };
}

function eventNames(events: CursorStreamEvent[]): string[] {
	return events.map((event) =>
		event.subtype === undefined ? event.type : `${event.type}:${event.subtype}`,
	);
}

type SendOptions = { onDelta: (args: { update: Record<string, unknown> }) => Promise<void> };

describe("CursorSdkRunner", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	it("creates local agents with Auto Review enabled by default", async () => {
		const agent = sdkAgent("agent-real");
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		await runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: await runner.createChat(),
			prompt: "hello",
		}).completed;

		expect(sdkMocks.agentCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				local: expect.objectContaining({ cwd: "/tmp/project", autoReview: true }),
			}),
		);
	});

	it("loads user and project settings from every workspace root", async () => {
		const agent = sdkAgent("agent-roots");
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		await runner.startPrompt({
			workspace: "/tmp/repos",
			workspaceRoots: ["/tmp/repos", "/tmp/repos/core", "/tmp/repos/infra"],
			prompt: "hello",
		}).completed;
		await runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" }).completed;

		expect(sdkMocks.agentCreate).toHaveBeenNthCalledWith(
			1,
			expect.objectContaining({
				local: expect.objectContaining({
					cwd: "/tmp/repos",
					dirs: ["/tmp/repos", "/tmp/repos/core", "/tmp/repos/infra"],
					settingSources: ["user", "project"],
				}),
			}),
		);
		expect(sdkMocks.agentCreate.mock.calls[1]?.[0].local).not.toHaveProperty("dirs");
	});

	it("adds the new chat prefix only to the first prompt of a new agent", async () => {
		const created = sdkAgent("agent-new");
		const resumed = sdkAgent("agent-saved");
		sdkMocks.agentCreate.mockResolvedValue(created);
		sdkMocks.agentResume.mockResolvedValue(resumed);
		const runner = new CursorSdkRunner("test-key", logger);
		const base = { workspace: "/tmp/project", newChatPromptPrefix: "<skills/>" };

		await runner.startPrompt({
			...base,
			backendSessionId: await runner.createChat(),
			prompt: "one",
		}).completed;
		await runner.startPrompt({ ...base, backendSessionId: "agent-new", prompt: "two" })
			.completed;
		await runner.startPrompt({ ...base, backendSessionId: "agent-saved", prompt: "three" })
			.completed;

		expect(created.send).toHaveBeenNthCalledWith(1, "<skills/>\n\none", expect.anything());
		expect(created.send).toHaveBeenNthCalledWith(2, "two", expect.anything());
		expect(resumed.send).toHaveBeenCalledWith("three", expect.anything());
	});

	it("resumes with Auto Review disabled after a change to Yolo, without SDK force", async () => {
		const reviewed = sdkAgent("agent-existing");
		const unrestricted = sdkAgent("agent-existing");
		sdkMocks.agentResume.mockResolvedValueOnce(reviewed).mockResolvedValueOnce(unrestricted);
		const runner = new CursorSdkRunner("test-key", logger);

		await runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: "agent-existing",
			prompt: "first",
			reviewPolicy: "auto-review",
		}).completed;
		await runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: "agent-existing",
			prompt: "second",
			reviewPolicy: "run-everything",
		}).completed;

		expect(reviewed.close).toHaveBeenCalledOnce();
		expect(sdkMocks.agentResume).toHaveBeenNthCalledWith(
			2,
			"agent-existing",
			expect.objectContaining({ local: expect.objectContaining({ autoReview: false }) }),
		);
		expect(unrestricted.send).toHaveBeenCalledWith(
			"second",
			expect.not.objectContaining({ local: expect.anything() }),
		);
	});

	it("creates a new agent and reports the missing one when a saved agent is gone", async () => {
		sdkMocks.agentResume.mockRejectedValue(
			Object.assign(new Error("Agent agent-gone not found"), { code: "agent_not_found" }),
		);
		const created = sdkAgent("agent-new");
		sdkMocks.agentCreate.mockResolvedValue(created);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: "agent-gone",
			prompt: "hello",
		}).completed;

		expect(created.send).toHaveBeenCalledOnce();
		expect(result.events[0]).toEqual({
			type: "system",
			subtype: "init",
			session_id: "agent-new",
			missing_session_id: "agent-gone",
		});
		expect(result.exitCode).toBe(0);
	});

	it("fails the run when resuming a saved agent fails for another reason", async () => {
		sdkMocks.agentResume.mockRejectedValue(
			Object.assign(new Error("database locked"), { code: "storage_error" }),
		);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: "agent-existing",
			prompt: "hello",
		}).completed;

		expect(sdkMocks.agentCreate).not.toHaveBeenCalled();
		expect(result.exitCode).toBe(1);
	});

	it("reads the billed cost of real agents only", async () => {
		sdkMocks.agentGetUsage.mockResolvedValue({
			usage: {},
			cost: { chargedCents: 12.5, rawCostCents: 40 },
			runs: [],
		});
		const runner = new CursorSdkRunner("test-key", logger);

		await expect(runner.getChatCost("agent-real")).resolves.toEqual({
			chargedCents: 12.5,
			rawCostCents: 40,
		});
		await expect(runner.getChatCost(await runner.createChat())).resolves.toBeUndefined();

		expect(sdkMocks.agentGetUsage).toHaveBeenCalledOnce();
		expect(sdkMocks.agentGetUsage).toHaveBeenCalledWith("agent-real", { apiKey: "test-key" });
	});

	it("stops reading cost when the account does not have the feature", async () => {
		sdkMocks.agentGetUsage.mockRejectedValue(
			Object.assign(new Error("not available"), { code: "feature_unavailable" }),
		);
		const runner = new CursorSdkRunner("test-key", logger);

		await expect(runner.getChatCost("agent-a")).resolves.toBeUndefined();
		await expect(runner.getChatCost("agent-b")).resolves.toBeUndefined();

		expect(sdkMocks.agentGetUsage).toHaveBeenCalledOnce();
	});

	it("returns no cost for a missing agent and rethrows other cost errors", async () => {
		sdkMocks.agentGetUsage
			.mockRejectedValueOnce(Object.assign(new Error("gone"), { code: "agent_not_found" }))
			.mockRejectedValueOnce(Object.assign(new Error("offline"), { code: "network_error" }));
		const runner = new CursorSdkRunner("test-key", logger);

		await expect(runner.getChatCost("agent-gone")).resolves.toBeUndefined();
		await expect(runner.getChatCost("agent-a")).rejects.toThrow("offline");
	});

	it("forks only real agents, in the store of each workspace", async () => {
		const opened: string[] = [];
		const runner = new CursorSdkRunner("test-key", logger, async (workspace) => {
			opened.push(workspace);
			return {
				agents: { get: async () => null },
			} as unknown as ForkableLocalAgentStore;
		});

		await expect(
			runner.forkChat({
				backendSessionId: await runner.createChat(),
				sourceWorkspace: "/tmp/a",
				workspace: "/tmp/a",
			}),
		).resolves.toBeUndefined();
		expect(opened).toEqual([]);

		await expect(
			runner.forkChat({
				backendSessionId: "agent-missing",
				sourceWorkspace: "/tmp/a",
				workspace: "/tmp/b",
			}),
		).resolves.toBeUndefined();
		expect(opened).toEqual(["/tmp/a", "/tmp/b"]);
	});

	it("forwards ACP MCP servers and image chunks to the SDK", async () => {
		const agent = sdkAgent("agent-real");
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "inspect",
			images: [{ data: "aW1hZ2U=", mimeType: "image/png" }],
			mcpServers: [{ name: "local", command: "/bin/tool", args: ["serve"], env: [] }],
		}).completed;

		expect(sdkMocks.agentCreate).toHaveBeenCalledWith(
			expect.objectContaining({
				mcpServers: {
					local: { type: "stdio", command: "/bin/tool", args: ["serve"], env: {} },
				},
			}),
		);
		expect(agent.send).toHaveBeenCalledWith(
			{ text: "inspect", images: [{ data: "aW1hZ2U=", mimeType: "image/png" }] },
			expect.not.objectContaining({ mcpServers: expect.anything() }),
		);
	});

	it("ends a tool call that the run left without a result", async () => {
		const agent = sdkAgent("agent-real", [
			{
				type: "tool_call",
				call_id: "call-1",
				name: "mcp",
				args: { tool: "dangerous" },
				status: "running",
			},
			{
				type: "tool_call",
				call_id: "call-1",
				name: "mcp",
				args: { tool: "dangerous" },
				status: "running",
			},
		]);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const events: CursorStreamEvent[] = [];

		await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "run it",
			onEvent: (event) => {
				events.push(event);
			},
		}).completed;

		expect(events).toContainEqual(
			expect.objectContaining({
				type: "tool_call",
				subtype: "completed",
				tool_call: expect.objectContaining({
					mcpToolCall: expect.objectContaining({ result: expect.any(Object) }),
				}),
			}),
		);
		expect(events.filter((event) => event.subtype === "started")).toHaveLength(1);
	});

	it("reports the turn total with the number of model calls when no call was reported", async () => {
		const usage = {
			inputTokens: 16_000,
			outputTokens: 90,
			cacheReadTokens: 11_000,
			cacheWriteTokens: 0,
		};
		const agent = {
			...sdkAgent("agent-real"),
			send: vi.fn(async (_message: unknown, options: unknown) => {
				const { onDelta } = options as {
					onDelta: (args: { update: Record<string, unknown> }) => Promise<void>;
				};
				for (const modelCallId of ["call-a", "call-a", "call-b"]) {
					const toolCall = { type: "shell", args: {} };
					await onDelta({
						update: { type: "tool-call-started", callId: "c", modelCallId, toolCall },
					});
				}
				await onDelta({ update: { type: "turn-ended", usage } });
				return sdkRun([{ type: "usage", agent_id: "agent-real", run_id: "r", usage }]);
			}),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const events: CursorStreamEvent[] = [];

		await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "hello",
			modelId: "gpt-5.6-sol",
			contextValue: "1m",
			modelCatalog: [
				{
					modelId: "gpt-5.6-sol",
					name: "GPT-5.6 Sol",
					parameters: [{ id: "context", values: [{ value: "272k" }, { value: "1m" }] }],
				},
			],
			onEvent: (event) => {
				events.push(event);
			},
		}).completed;

		expect(agent.send).toHaveBeenCalledWith(
			"hello",
			expect.objectContaining({
				model: { id: "gpt-5.6-sol", params: [{ id: "context", value: "1m" }] },
			}),
		);
		expect(events.filter((event) => event.type === "usage")).toEqual([
			{ type: "usage", usage, model_calls: 3 },
		]);
	});

	it("treats a standalone Cursor transport diagnostic as a failed run", async () => {
		const diagnostic = "Error: RetriableError: WritableIterable is closed";
		const agent = sdkAgent("agent-real", [
			{
				type: "assistant",
				agent_id: "agent-real",
				run_id: "run-1",
				message: { role: "assistant", content: [{ type: "text", text: diagnostic }] },
			},
		]);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "hello",
		}).completed;

		expect(result).toMatchObject({
			exitCode: 1,
			stderr: diagnostic,
			resultEvent: { type: "result", subtype: "transport_error", is_error: true },
		});
		expect(agent.close).toHaveBeenCalledOnce();
	});

	it("carries the SDK error code and request id, and logs the failure", async () => {
		const agent = sdkAgent("agent-real");
		const failedRun = Object.assign(sdkRun(), {
			id: "run-1",
			wait: vi.fn(async () => ({
				id: "run-1",
				requestId: "req-1",
				status: "error",
				error: { message: "[resource_exhausted] Error", code: "resource_exhausted" },
			})),
		});
		agent.send.mockResolvedValue(failedRun as unknown as ReturnType<typeof sdkRun>);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const errorLog = vi.fn();
		const runner = new CursorSdkRunner("test-key", { log() {}, error: errorLog });

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "hello",
			modelId: "claude-opus-5-5",
		}).completed;

		expect(result.resultEvent).toMatchObject({
			subtype: "error",
			is_error: true,
			result: "[resource_exhausted] Error",
			error_code: "resource_exhausted",
			request_id: "req-1",
		});
		expect(errorLog).toHaveBeenCalledWith(
			"[cursor-acp] SDK run failed:",
			expect.stringContaining('"code":"resource_exhausted"'),
		);
		expect(errorLog.mock.calls[0]![1]).toContain('"model":"claude-opus-5-5"');
	});

	it("carries structured fields from a thrown SDK error", async () => {
		const agent = sdkAgent("agent-real");
		agent.send.mockRejectedValue(
			Object.assign(new Error("Slow down"), {
				code: "resource_exhausted",
				isRetryable: true,
				requestId: "req-2",
			}),
		);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" })
			.completed;

		expect(result.resultEvent).toMatchObject({
			is_error: true,
			error_code: "resource_exhausted",
			request_id: "req-2",
			retryable: true,
		});
	});

	it("does not mistake an explanation containing a transport diagnostic for failure", async () => {
		const agent = sdkAgent("agent-real", [
			{
				type: "assistant",
				agent_id: "agent-real",
				run_id: "run-1",
				message: {
					role: "assistant",
					content: [
						{
							type: "text",
							text: "The SDK returned Error: RetriableError: WritableIterable is closed",
						},
					],
				},
			},
		]);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "explain the error",
		}).completed;

		expect(result.resultEvent).toMatchObject({ subtype: "success", is_error: false });
		expect(agent.close).not.toHaveBeenCalled();
	});

	it("classifies the final assistant segment after a tool call", async () => {
		const diagnostic = "Error: ConnectError: [unavailable] transport closed";
		const agent = sdkAgent("agent-real", [
			{
				type: "assistant",
				agent_id: "agent-real",
				run_id: "run-1",
				message: {
					role: "assistant",
					content: [{ type: "text", text: "I will inspect the repository." }],
				},
			},
			{
				type: "tool_call",
				agent_id: "agent-real",
				run_id: "run-1",
				call_id: "call-1",
				name: "read",
				args: { path: "README.md" },
				status: "completed",
				result: { content: "ok" },
			},
			{
				type: "assistant",
				agent_id: "agent-real",
				run_id: "run-1",
				message: { role: "assistant", content: [{ type: "text", text: diagnostic }] },
			},
		]);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "inspect",
		}).completed;

		expect(result.stderr).toBe(diagnostic);
		expect(result.resultEvent).toMatchObject({ subtype: "transport_error", is_error: true });
	});

	it("does not dispatch a prompt cancelled while agent creation is pending", async () => {
		let resolveAgent: ((agent: ReturnType<typeof sdkAgent>) => void) | undefined;
		const created = new Promise<ReturnType<typeof sdkAgent>>((resolve) => {
			resolveAgent = resolve;
		});
		const agent = sdkAgent("agent-real");
		sdkMocks.agentCreate.mockReturnValue(created);
		const runner = new CursorSdkRunner("test-key", logger);

		const prompt = runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" });
		prompt.cancel();
		resolveAgent?.(agent);
		const result = await prompt.completed;

		expect(agent.send).not.toHaveBeenCalled();
		expect(result.resultEvent).toMatchObject({ subtype: "cancelled", is_error: false });
	});

	it("completes cancellation without waiting for stalled agent creation", async () => {
		const agent = sdkAgent("agent-real");
		let resolveAgent: ((agent: ReturnType<typeof sdkAgent>) => void) | undefined;
		sdkMocks.agentCreate.mockReturnValue(
			new Promise<ReturnType<typeof sdkAgent>>((resolve) => {
				resolveAgent = resolve;
			}),
		);
		const runner = new CursorSdkRunner("test-key", logger);

		const prompt = runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" });
		prompt.cancel();
		const result = await prompt.completed;

		expect(result.resultEvent).toMatchObject({ subtype: "cancelled", is_error: false });
		resolveAgent?.(agent);
		await vi.waitFor(() => expect(agent.close).toHaveBeenCalledOnce());
		expect(agent.send).not.toHaveBeenCalled();
	});

	it("cancels a run that becomes available after cancellation", async () => {
		let resolveSend: ((run: ReturnType<typeof sdkRun>) => void) | undefined;
		const sendCompleted = new Promise<ReturnType<typeof sdkRun>>((resolve) => {
			resolveSend = resolve;
		});
		const run = sdkRun();
		const agent = {
			agentId: "agent-real",
			close: vi.fn(),
			send: vi.fn(() => sendCompleted),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const prompt = runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" });

		await vi.waitFor(() => expect(agent.send).toHaveBeenCalledOnce());
		prompt.cancel();
		resolveSend?.(run);
		const result = await prompt.completed;

		expect(run.cancel).toHaveBeenCalledOnce();
		expect(result.resultEvent).toMatchObject({ subtype: "cancelled", is_error: false });
	});

	it("retires an SDK agent when cancelled dispatch does not settle", async () => {
		const agent = {
			agentId: "agent-real",
			close: vi.fn(),
			send: vi.fn(() => new Promise<never>(() => {})),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger, undefined, 20);
		const prompt = runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" });
		while (agent.send.mock.calls.length === 0) {
			await Promise.resolve();
		}

		prompt.cancel();
		const result = await prompt.completed;

		expect(agent.close).toHaveBeenCalledOnce();
		expect(result.resultEvent).toMatchObject({ subtype: "cancelled", is_error: false });
	});

	it("waits for the SDK run before it steers, and stops steering when the run ends", async () => {
		let resolveAgent!: (agent: ReturnType<typeof sdkAgent>) => void;
		sdkMocks.agentCreate.mockReturnValue(
			new Promise<ReturnType<typeof sdkAgent>>((resolve) => {
				resolveAgent = resolve;
			}),
		);
		let finishStream!: () => void;
		const streamFinished = new Promise<void>((resolve) => {
			finishStream = resolve;
		});
		const run = {
			...sdkRun(),
			steer: vi.fn(async () => "complete_delivered" as const),
			async *stream() {
				await streamFinished;
				yield* [];
			},
		};
		const agent = { agentId: "agent-real", close: vi.fn(), send: vi.fn(async () => run) };
		const runner = new CursorSdkRunner("test-key", logger);
		const prompt = runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" });

		const steered = prompt.steer?.("also this");
		resolveAgent(agent);
		await expect(steered).resolves.toBe("complete_delivered");
		expect(run.steer).toHaveBeenCalledWith("also this");

		finishStream();
		await prompt.completed;
		await expect(prompt.steer?.("too late")).resolves.toBe("revert_to_followup");
		expect(run.steer).toHaveBeenCalledOnce();
	});

	it("expires a run that keeps the agent busy, then sends", async () => {
		const run = sdkRun();
		const agent = {
			agentId: "agent-saved",
			close: vi.fn(),
			send: vi
				.fn()
				.mockRejectedValueOnce(
					Object.assign(new Error("Agent agent-saved already has active run run-1."), {
						code: "agent_busy",
					}),
				)
				.mockResolvedValueOnce(run),
		};
		sdkMocks.agentResume.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: "agent-saved",
			prompt: "hello",
		}).completed;

		expect(result.exitCode).toBe(0);
		expect(agent.send).toHaveBeenNthCalledWith(
			2,
			"hello",
			expect.objectContaining({ local: { force: true } }),
		);
	});

	it("checks a model against the current model list when the SDK list is out of date", async () => {
		const agent = sdkAgent("agent-new");
		let catalogDuringRetry: string | undefined;
		sdkMocks.agentCreate
			.mockRejectedValueOnce(
				new Error(
					"Cannot use this model: brand-new. Available models: gpt-5.2. Use Cursor.models.list() to discover valid selections.",
				),
			)
			.mockImplementationOnce(async () => {
				catalogDuringRetry = process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON;
				return agent;
			});
		sdkMocks.modelList.mockResolvedValue([
			{ id: "gpt-5.2", displayName: "GPT-5.2" },
			{
				id: "brand-new",
				displayName: "Brand New",
				variants: [
					{
						params: [{ id: "context", value: "1m" }],
						displayName: "1M",
						isMaxMode: true,
					},
				],
			},
		]);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			modelId: "brand-new",
			prompt: "hello",
		}).completed;

		expect(result.exitCode).toBe(0);
		expect(JSON.parse(catalogDuringRetry!)).toEqual([
			{ id: "gpt-5.2" },
			{
				id: "brand-new",
				variants: [
					{
						params: [{ id: "context", value: "1m" }],
						displayName: "1M",
						isMaxMode: true,
					},
				],
			},
		]);
		expect(process.env.CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON).toBeUndefined();
	});

	it("does not retry a model that the current model list does not have", async () => {
		const error = new Error(
			"Cannot use this model: retired. Available models: gpt-5.2. Use Cursor.models.list() to discover valid selections.",
		);
		sdkMocks.agentCreate.mockRejectedValue(error);
		sdkMocks.modelList.mockResolvedValue([{ id: "gpt-5.2", displayName: "GPT-5.2" }]);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			modelId: "retired",
			prompt: "hello",
		}).completed;

		expect(sdkMocks.agentCreate).toHaveBeenCalledOnce();
		expect(result.resultEvent).toMatchObject({ is_error: true });
	});

	it("shares one model list request between sessions that open together", async () => {
		sdkMocks.modelList.mockResolvedValue([{ id: "gpt-5.2", displayName: "GPT-5.2" }]);
		const runner = new CursorSdkRunner("test-key", logger);

		const [first, second] = await Promise.all([runner.listModels(), runner.listModels()]);
		await runner.listModels();

		expect(sdkMocks.modelList).toHaveBeenCalledOnce();
		expect(first).toEqual(second);
		expect(first.map((model) => model.modelId)).toEqual(["auto", "gpt-5.2"]);
	});

	it("does not keep a failed model list request", async () => {
		sdkMocks.modelList
			.mockRejectedValueOnce(new Error("offline"))
			.mockResolvedValueOnce([{ id: "gpt-5.2", displayName: "GPT-5.2" }]);
		const runner = new CursorSdkRunner("test-key", logger);

		await expect(runner.listModels()).rejects.toThrow("offline");
		await expect(runner.listModels()).resolves.toHaveLength(2);
	});

	it("does not blame Auto Review for an unfinished tool call in Yolo mode", async () => {
		const agent = sdkAgent("agent-real", [
			{
				type: "tool_call",
				agent_id: "agent-real",
				run_id: "run-1",
				call_id: "call-1",
				name: "shell",
				args: { command: "ls" },
				status: "running",
			},
		]);
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "list",
			reviewPolicy: "run-everything",
		}).completed;

		const completed = result.events.find(
			(event) => event.type === "tool_call" && event.subtype === "completed",
		);
		expect(JSON.stringify(completed)).toContain("The tool call ended without a result");
		expect(JSON.stringify(completed)).not.toContain("rejected");
	});

	it("cancels the SDK run when reporting its events fails", async () => {
		const run = sdkRun([
			{
				type: "assistant",
				agent_id: "agent-real",
				run_id: "run-1",
				message: { role: "assistant", content: [{ type: "text", text: "hi" }] },
			},
		]);
		sdkMocks.agentCreate.mockResolvedValue({
			agentId: "agent-real",
			close: vi.fn(),
			send: vi.fn(async () => run),
		});
		const runner = new CursorSdkRunner("test-key", logger);

		const result = await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "hello",
			onEvent: (event) => {
				if (event.type === "assistant") {
					throw new Error("client gone");
				}
			},
		}).completed;

		expect(run.cancel).toHaveBeenCalledOnce();
		expect(result.exitCode).toBe(1);
	});

	it("closes the SDK agent of a closed chat", async () => {
		const agent = sdkAgent("agent-real");
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		await runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" }).completed;

		await runner.closeChat("agent-real");
		await runner.dispose();

		expect(agent.close).toHaveBeenCalledOnce();
	});

	it("drains final SDK events after cancellation before completing", async () => {
		let finishCancellation: (() => void) | undefined;
		const cancellation = new Promise<void>((resolve) => {
			finishCancellation = resolve;
		});
		let toolStarted: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			toolStarted = resolve;
		});
		const run = {
			cancel: vi.fn(async () => finishCancellation?.()),
			async *stream() {
				yield {
					type: "tool_call",
					agent_id: "agent-real",
					run_id: "run-1",
					call_id: "call-1",
					name: "shell",
					args: { command: "sleep 10" },
					status: "running",
				};
				await cancellation;
				yield {
					type: "tool_call",
					agent_id: "agent-real",
					run_id: "run-1",
					call_id: "call-1",
					name: "shell",
					args: { command: "sleep 10" },
					status: "error",
					result: { message: "Cancelled" },
				};
			},
			wait: vi.fn(async () => ({ status: "cancelled" as const })),
		};
		const agent = {
			agentId: "agent-real",
			close: vi.fn(),
			send: vi.fn(async () => run),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const events: CursorStreamEvent[] = [];
		const prompt = runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "wait",
			onEvent: (event) => {
				events.push(event);
				if (event.type === "tool_call" && event.subtype === "started") {
					toolStarted?.();
				}
			},
		});

		await started;
		prompt.cancel();
		const result = await prompt.completed;

		expect(run.cancel).toHaveBeenCalledOnce();
		expect(events.map((event) => [event.type, event.subtype])).toEqual(
			expect.arrayContaining([
				["tool_call", "completed"],
				["result", "cancelled"],
			]),
		);
		expect(result.resultEvent).toMatchObject({ subtype: "cancelled", is_error: false });
	});

	it("reports live shell and subagent deltas and the connection state", async () => {
		let capturedOnConnectionState: ((state: unknown) => void) | undefined;
		const agent = {
			agentId: "agent-deltas",
			close: vi.fn(),
			send: vi.fn(
				async (
					_message: unknown,
					options?: { onDelta?: (args: { update: unknown }) => Promise<void> | void },
				) => {
					capturedOnConnectionState?.({ state: "reconnecting", attempt: 1 });
					await options?.onDelta?.({
						update: {
							type: "shell-tool-call-delta",
							callId: "sh-1",
							modelCallId: "mc-1",
							stream: "stdout",
							content: "line 1\n",
						},
					});
					await options?.onDelta?.({
						update: {
							type: "tool-call-delta",
							callId: "task-1",
							modelCallId: "mc-1",
							taskUpdate: { type: "text-delta", text: "subagent chunk" },
						},
					});
					return sdkRun([
						toolCall({ call_id: "sh-1", name: "shell" }),
						toolCall({ call_id: "task-1", name: "task" }),
					]);
				},
			),
		};
		sdkMocks.agentCreate.mockImplementation(
			async (opts: { local?: { onConnectionStateChange?: (state: unknown) => void } }) => {
				capturedOnConnectionState = opts.local?.onConnectionStateChange;
				return agent;
			},
		);

		const runner = new CursorSdkRunner("test-key", logger);
		const streamed: CursorStreamEvent[] = [];
		await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "go",
			onEvent: (event) => {
				streamed.push(event);
			},
		}).completed;

		expect(streamed).toContainEqual({
			type: "connection_state",
			state: "reconnecting",
			attempt: 1,
		});
		expect(streamed).toContainEqual({
			type: "shell_output_delta",
			call_id: "sh-1",
			stream: "stdout",
			content: "line 1\n",
		});
		expect(streamed).toContainEqual({
			type: "subagent_delta",
			call_id: "task-1",
			task_update: { type: "text-delta", text: "subagent chunk" },
		});
	});

	describe("token counts", () => {
		const call = (inputTokens: number, outputTokens: number) => ({
			inputTokens,
			outputTokens,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
		});
		const completed = (usage: ReturnType<typeof call>) => ({
			type: "model-call-completed",
			modelCallId: "mc",
			usage,
		});

		/** The usage events of a run with these updates. */
		async function usageEvents(updates: Record<string, unknown>[], modelId?: string) {
			sdkMocks.agentCreate.mockResolvedValue({
				...sdkAgent("agent-real"),
				send: vi.fn(async (_message: unknown, { onDelta }: SendOptions) => {
					for (const update of updates) {
						await onDelta({ update });
					}
					return sdkRun(
						updates.flatMap(({ type, usage }) =>
							type === "turn-ended" ? [{ type: "usage", usage }] : [],
						),
					);
				}),
			});
			const { events } = await new CursorSdkRunner("test-key", logger).startPrompt({
				workspace: "/tmp/project",
				prompt: "go",
				modelId,
			}).completed;
			return events.filter((event) => event.type === "usage");
		}

		it("reports each model call once, also in a run with several turns", async () => {
			const updates = [
				completed(call(1_000, 10)),
				completed(call(2_000, 20)),
				{ type: "turn-ended", usage: call(3_000, 30) },
				completed(call(4_000, 40)),
				{ type: "turn-ended", usage: call(4_000, 40) },
			];

			expect(await usageEvents(updates, "gpt-5.2")).toEqual([
				{ type: "usage", usage: call(1_000, 10), context_tokens: 1_010, model: "gpt-5.2" },
				{ type: "usage", usage: call(2_000, 20), context_tokens: 2_020, model: "gpt-5.2" },
				{ type: "usage", usage: call(4_000, 40), context_tokens: 4_040, model: "gpt-5.2" },
			]);
		});

		it("reports the rest of the turn total without a model", async () => {
			const updates = [
				completed(call(1_000, 10)),
				{ type: "turn-ended", usage: call(1_500, 15) },
			];

			expect((await usageEvents(updates, "gpt-5.2"))[1]).toEqual({
				type: "usage",
				usage: call(500, 5),
			});
		});

		it("reports the end of each turn", async () => {
			sdkMocks.agentCreate.mockResolvedValue({
				...sdkAgent("agent-real"),
				send: vi.fn(async (_message: unknown, { onDelta }: SendOptions) => {
					await onDelta({ update: { type: "turn-ended" } });
					await onDelta({ update: completed(call(1_000, 10)) });
					await onDelta({ update: { type: "turn-ended", usage: call(1_000, 10) } });
					return sdkRun();
				}),
			});
			const types: string[] = [];

			await new CursorSdkRunner("test-key", logger).startPrompt({
				workspace: "/tmp/project",
				prompt: "go",
				onEvent: ({ type }) => void types.push(type),
			}).completed;

			expect(types).toEqual(["system", "turn_ended", "usage", "turn_ended", "result"]);
		});

		it("does not name a model that Cursor selects", async () => {
			expect(await usageEvents([completed(call(1_000, 10))])).toEqual([
				{ type: "usage", usage: call(1_000, 10), context_tokens: 1_010 },
			]);
		});

		it("reports the tokens of a summarization", async () => {
			sdkMocks.agentResume.mockResolvedValue({
				...sdkAgent("agent-real"),
				summarize: vi.fn(async () => sdkRun([{ type: "usage", usage: call(9_000, 90) }])),
			});
			const events: CursorStreamEvent[] = [];

			await new CursorSdkRunner("test-key", logger).summarizeChat({
				backendSessionId: "agent-real",
				workspace: "/tmp/project",
				onEvent: (event) => {
					events.push(event);
				},
			});

			expect(events).toContainEqual({
				type: "usage",
				usage: call(9_000, 90),
				model_calls: 1,
			});
		});
	});

	it("leaves the choice of the key to the SDK when it gets none", async () => {
		vi.stubEnv("CURSOR_API_KEY", "env-key");
		sdkMocks.agentCreate.mockResolvedValue(sdkAgent("agent-real"));
		sdkMocks.modelList.mockResolvedValue([]);
		const runner = new CursorSdkRunner(undefined, logger);

		await runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" }).completed;
		await runner.listModels();
		vi.unstubAllEnvs();

		expect(sdkMocks.agentCreate.mock.lastCall?.[0]).not.toHaveProperty("apiKey");
		expect(sdkMocks.modelList).toHaveBeenCalledWith(undefined);
	});

	it("treats SDK queued steer outcomes as delivered", async () => {
		let finishStream!: () => void;
		const streamFinished = new Promise<void>((resolve) => {
			finishStream = resolve;
		});
		const run = {
			...sdkRun(),
			steer: vi.fn(async () => ({ outcome: "queued" as const })),
			async *stream() {
				await streamFinished;
				for (const item of []) yield item;
			},
		};
		sdkMocks.agentCreate.mockResolvedValue({
			agentId: "agent-steer",
			close: vi.fn(),
			send: vi.fn(async () => run),
		});

		const runner = new CursorSdkRunner("test-key", logger);
		const prompt = runner.startPrompt({ workspace: "/tmp/project", prompt: "hello" });
		const outcome = await prompt.steer!("follow up");
		finishStream();
		await prompt.completed;

		expect(outcome).toBe("complete_delivered");
	});

	it("summarizes, deletes chats, and disposes local stores", async () => {
		const summarizeRun = sdkRun([
			{ type: "summary", agent_id: "agent-1", run_id: "r-sum", status: "running" },
			{ type: "summary", agent_id: "agent-1", run_id: "r-sum", status: "completed" },
		]);
		summarizeRun.wait.mockResolvedValue({ status: "finished", result: "Compact summary" });
		const agent = {
			agentId: "agent-1",
			close: vi.fn(),
			send: vi.fn(async () => sdkRun()),
			summarize: vi.fn(async () => summarizeRun),
		};
		sdkMocks.agentResume.mockResolvedValue(agent);
		sdkMocks.agentDelete.mockResolvedValue(undefined);
		sdkMocks.agentDisposeLocalStores.mockResolvedValue(undefined);

		const runner = new CursorSdkRunner("test-key", logger);
		const events: CursorStreamEvent[] = [];
		const summary = await runner.summarizeChat({
			backendSessionId: "agent-1",
			workspace: "/tmp/project",
			onEvent: (event) => {
				events.push(event);
			},
		});

		expect(summary).toEqual({ summary: "Compact summary" });
		expect(events).toEqual([
			{ type: "summary", status: "running" },
			{ type: "summary_text", text: "Compact summary" },
			{ type: "summary", status: "completed" },
		]);

		await runner.deleteChat("agent-1", "/tmp/project");
		expect(agent.close).toHaveBeenCalledOnce();
		expect(sdkMocks.agentDelete).toHaveBeenCalledWith("agent-1", {
			cwd: "/tmp/project",
			apiKey: "test-key",
		});

		await runner.dispose();
		expect(sdkMocks.agentDisposeLocalStores).toHaveBeenCalledOnce();
	});

	it("reports the complete arguments of a tool call once", async () => {
		const agent = {
			...sdkAgent("agent-real"),
			send: vi.fn(async (_message: unknown, { onDelta }: SendOptions) => ({
				...sdkRun(),
				async *stream() {
					yield toolCall({ args: { command: "l" } });
					await onDelta({
						update: {
							type: "tool-call-started",
							callId: "call-1",
							modelCallId: "m",
							toolCall: { type: "shell", args: { command: "ls -a" } },
						},
					});
					// Messages from before the delta can still wait in the queue.
					yield toolCall({ args: { command: "ls" } });
					yield toolCall({ args: { command: "ls " } });
					yield toolCall({ args: { command: "ls -a" } });
					yield toolCall({ args: { command: "ls -a" } });
					yield toolCall({ args: { command: "ls -a" }, status: "completed" });
				},
			})),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const { events } = await runner.startPrompt({ workspace: "/tmp/project", prompt: "go" })
			.completed;

		expect(eventNames(events)).toEqual([
			"system:init",
			"tool_call:started",
			"tool_call:updated",
			"tool_call:completed",
			"result:success",
		]);
		expect(events[2]).toMatchObject({
			call_id: "call-1",
			tool_call: { shellToolCall: { args: { command: "ls -a" } } },
		});
	});

	it("holds back tool deltas until the client knows the tool call", async () => {
		const chunk = (content: string) => ({
			update: { type: "shell-tool-call-delta", callId: "call-1", stream: "stdout", content },
		});
		let sendDelta!: SendOptions["onDelta"];
		const agent = {
			...sdkAgent("agent-real"),
			send: vi.fn(async (_message: unknown, { onDelta }: SendOptions) => {
				sendDelta = onDelta;
				await onDelta(chunk("1"));
				return sdkRun([assistantText("hi"), toolCall()]);
			}),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const seen: string[] = [];

		await runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "go",
			onEvent: async (event) => {
				seen.push(event.type === "shell_output_delta" ? String(event.content) : event.type);
				if (event.type === "tool_call" && event.subtype === "started") {
					await sendDelta(chunk("2"));
				}
				if (event.content === "1") {
					await sendDelta(chunk("3"));
				}
			},
		}).completed;

		expect(seen).toEqual([
			"system",
			"assistant",
			"tool_call",
			"1",
			"2",
			"3",
			"tool_call",
			"result",
		]);
	});

	it("reports a repeated status warning once", async () => {
		const status = { type: "status", agent_id: "agent-real", run_id: "run-1" };
		sdkMocks.agentCreate.mockResolvedValue(
			sdkAgent("agent-real", [
				{ ...status, status: "RUNNING", message: "Out of disk space" },
				{ ...status, status: "FINISHED", message: "Out of disk space" },
			]),
		);
		const runner = new CursorSdkRunner("test-key", logger);

		const { events } = await runner.startPrompt({ workspace: "/tmp/project", prompt: "go" })
			.completed;

		expect(events.filter((event) => event.type === "warning")).toEqual([
			{ type: "warning", text: "Out of disk space" },
		]);
	});

	it("leaves plan mode explicitly", async () => {
		const agent = sdkAgent("agent-real");
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const base = { workspace: "/tmp/project", prompt: "go" };

		await runner.startPrompt({ ...base, modeId: "plan" }).completed;
		await runner.startPrompt({ ...base, backendSessionId: "agent-real" }).completed;

		expect(agent.send).toHaveBeenNthCalledWith(
			1,
			"go",
			expect.objectContaining({ mode: "plan" }),
		);
		expect(agent.send).toHaveBeenNthCalledWith(
			2,
			"go",
			expect.objectContaining({ mode: "agent" }),
		);
	});

	it("does not send image URLs, which local agents reject", async () => {
		const agent = sdkAgent("agent-real");
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const inline = { data: "aW1hZ2U=", mimeType: "image/png" };
		const link = { url: "https://example.com/a.png" };
		const base = { workspace: "/tmp/project", prompt: "look" };

		await runner.startPrompt({ ...base, images: [link] }).completed;
		await runner.startPrompt({ ...base, images: [link, inline] }).completed;

		expect(agent.send).toHaveBeenNthCalledWith(1, "look", expect.anything());
		expect(agent.send).toHaveBeenNthCalledWith(
			2,
			{ text: "look", images: [inline] },
			expect.anything(),
		);
	});

	it("reads the model aliases", async () => {
		sdkMocks.modelList.mockResolvedValue([
			{ id: "gpt-5.2", displayName: "GPT-5.2", aliases: ["gpt-latest"] },
		]);

		const models = await new CursorSdkRunner("test-key", logger).listModels();

		expect(models.at(-1)).toMatchObject({ modelId: "gpt-5.2", aliases: ["gpt-latest"] });
	});

	it.each([
		["ends with an error", async () => ({ status: "error", error: { message: "Lost" } })],
		["throws", async () => Promise.reject(new Error("Lost"))],
	])("closes running tool calls when the run %s", async (_name, wait) => {
		const agent = {
			...sdkAgent("agent-real"),
			send: vi.fn(async () => ({ ...sdkRun([toolCall()]), wait })),
		};
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);

		const { events } = await runner.startPrompt({ workspace: "/tmp/project", prompt: "go" })
			.completed;

		expect(eventNames(events)).toEqual([
			"system:init",
			"tool_call:started",
			"tool_call:completed",
			"result:error",
		]);
		expect(JSON.stringify(events[2])).toContain("run ended before this tool call finished");
		expect(JSON.stringify(events[2])).not.toContain("rejected");
	});

	it("repeats the new chat prefix until a run has completed", async () => {
		const agent = sdkAgent("agent-new");
		agent.send.mockResolvedValueOnce({
			...sdkRun(),
			wait: vi.fn(async () => ({
				status: "error",
				result: "",
				error: { message: "Slow down", code: "resource_exhausted" },
			})),
		});
		sdkMocks.agentCreate.mockResolvedValue(agent);
		const runner = new CursorSdkRunner("test-key", logger);
		const base = { workspace: "/tmp/project", newChatPromptPrefix: "<skills/>" };

		await runner.startPrompt({ ...base, prompt: "one" }).completed;
		for (const prompt of ["one", "two"]) {
			await runner.startPrompt({ ...base, backendSessionId: "agent-new", prompt }).completed;
		}

		expect(agent.send.mock.calls.map(([message]: unknown[]) => message)).toEqual([
			"<skills/>\n\none",
			"<skills/>\n\none",
			"two",
		]);
	});

	it("reports nothing after a cancelled prompt has ended", async () => {
		const resume = deferred();
		const streamEnded = vi.fn();
		let sendDelta!: SendOptions["onDelta"];
		let reportConnection!: (state: unknown) => void;
		const run = {
			...sdkRun(),
			async *stream() {
				try {
					yield toolCall();
					await resume.promise;
					yield assistantText("late");
				} finally {
					streamEnded();
				}
			},
		};
		sdkMocks.agentCreate.mockImplementation(
			async (options: { local: { onConnectionStateChange: (state: unknown) => void } }) => {
				reportConnection = options.local.onConnectionStateChange;
				return {
					...sdkAgent("agent-real"),
					send: vi.fn(async (_message: unknown, { onDelta }: SendOptions) => {
						sendDelta = onDelta;
						return run;
					}),
				};
			},
		);
		const runner = new CursorSdkRunner("test-key", logger, undefined, 10);
		const events: CursorStreamEvent[] = [];
		const started = deferred();
		const prompt = runner.startPrompt({
			workspace: "/tmp/project",
			prompt: "go",
			onEvent: (event) => {
				events.push(event);
				if (event.type === "tool_call") started.resolve();
			},
		});
		await started.promise;
		prompt.cancel();
		await prompt.completed;

		resume.resolve();
		await sendDelta({
			update: {
				type: "shell-tool-call-delta",
				callId: "call-1",
				stream: "stdout",
				content: "x",
			},
		});
		reportConnection({ state: "connected" });
		await vi.waitFor(() => expect(streamEnded).toHaveBeenCalledOnce());

		expect(eventNames(events)).toEqual([
			"system:init",
			"tool_call:started",
			"result:cancelled",
		]);
	});

	it("keeps the agent of a newer prompt when a cancelled resume ends late", async () => {
		const stale = sdkAgent("agent-saved");
		const current = sdkAgent("agent-saved");
		const lateResume = deferred<typeof stale>();
		sdkMocks.agentResume.mockReturnValueOnce(lateResume.promise).mockResolvedValueOnce(current);
		const runner = new CursorSdkRunner("test-key", logger);
		const options = {
			workspace: "/tmp/project",
			backendSessionId: "agent-saved",
			prompt: "go",
		};

		const first = runner.startPrompt(options);
		first.cancel();
		await first.completed;
		await runner.startPrompt(options).completed;
		lateResume.resolve(stale);
		await vi.waitFor(() => expect(stale.close).toHaveBeenCalledOnce());

		expect(current.close).not.toHaveBeenCalled();
		await runner.closeChat("agent-saved");
		expect(current.close).toHaveBeenCalledOnce();
	});

	it("does not create an agent when the prompt was cancelled during the resume", async () => {
		let rejectResume!: (error: Error) => void;
		sdkMocks.agentResume.mockReturnValue(
			new Promise((_resolve, reject) => {
				rejectResume = reject;
			}),
		);
		const runner = new CursorSdkRunner("test-key", logger);
		const prompt = runner.startPrompt({
			workspace: "/tmp/project",
			backendSessionId: "agent-gone",
			prompt: "go",
		});
		prompt.cancel();
		rejectResume(Object.assign(new Error("not found"), { code: "agent_not_found" }));
		await prompt.completed;

		expect(sdkMocks.agentCreate).not.toHaveBeenCalled();
	});

	describe("credentials", () => {
		it("opens the agent again after an authentication error", async () => {
			const agent = {
				...sdkAgent("agent-real"),
				send: vi.fn(async () => ({
					...sdkRun(),
					wait: async () => ({
						status: "error",
						error: { message: "Not logged in", code: "NOT_LOGGED_IN" },
					}),
				})),
			};
			sdkMocks.agentCreate.mockResolvedValue(agent);
			sdkMocks.agentResume.mockResolvedValue(sdkAgent("agent-real"));
			const runner = new CursorSdkRunner(undefined, logger);
			const base = { workspace: "/tmp/project", prompt: "go" };

			await runner.startPrompt(base).completed;
			expect(agent.close).toHaveBeenCalledOnce();
			await runner.startPrompt({ ...base, backendSessionId: "agent-real" }).completed;

			expect(sdkMocks.agentResume).toHaveBeenCalledOnce();
		});

		it("closes idle agents at once and busy ones when their prompt ends", async () => {
			const idle = sdkAgent("agent-idle");
			const busy = sdkAgent("agent-busy");
			const finish = deferred();
			const started = deferred();
			busy.send.mockResolvedValue({
				...sdkRun(),
				async *stream() {
					started.resolve();
					await finish.promise;
					yield* [];
				},
			});
			sdkMocks.agentCreate.mockResolvedValueOnce(idle).mockResolvedValueOnce(busy);
			const runner = new CursorSdkRunner(undefined, logger);
			const options = { workspace: "/tmp/project", prompt: "go" };
			await runner.startPrompt(options).completed;
			const running = runner.startPrompt(options);
			await started.promise;

			runner.credentialsChanged();

			expect(idle.close).toHaveBeenCalledOnce();
			expect(busy.close).not.toHaveBeenCalled();
			finish.resolve();
			expect((await running.completed).exitCode).toBe(0);
			expect(busy.close).toHaveBeenCalledOnce();
		});

		it("reads the models and the cost of the new account", async () => {
			sdkMocks.modelList.mockResolvedValue([{ id: "gpt-5.2", displayName: "GPT-5.2" }]);
			sdkMocks.agentGetUsage.mockRejectedValue(
				Object.assign(new Error("not available"), { code: "feature_unavailable" }),
			);
			const runner = new CursorSdkRunner(undefined, logger);
			for (let account = 0; account < 2; account += 1) {
				await runner.listModels();
				await runner.getChatCost("agent-a");
				runner.credentialsChanged();
			}

			expect(sdkMocks.modelList).toHaveBeenCalledTimes(2);
			expect(sdkMocks.agentGetUsage).toHaveBeenCalledTimes(2);
		});
	});

	describe("summarizeChat", () => {
		const summary = (status: string) => ({
			type: "summary",
			agent_id: "agent-1",
			run_id: "r-sum",
			status,
		});

		function summarizeWith(run: unknown, extra: { signal?: AbortSignal } = {}) {
			sdkMocks.agentResume.mockResolvedValue({
				...sdkAgent("agent-1"),
				summarize: vi.fn(async () => run),
			});
			const events: CursorStreamEvent[] = [];
			const completed = new CursorSdkRunner("test-key", logger).summarizeChat({
				backendSessionId: "agent-1",
				workspace: "/tmp/project",
				onEvent: (event) => {
					events.push(event);
				},
				...extra,
			});
			return { completed, events };
		}

		it("fails when the conversation stays unchanged", async () => {
			const { completed } = summarizeWith(sdkRun([summary("running"), summary("error")]));

			await expect(completed).rejects.toThrow("the conversation is unchanged");
		});

		it("fails when the run is cancelled", async () => {
			const { completed } = summarizeWith({
				...sdkRun([summary("running")]),
				wait: async () => ({ status: "cancelled" }),
			});

			await expect(completed).rejects.toThrow("Summarization was cancelled");
		});

		it("reports an error instead of the completed status when the run fails", async () => {
			const { completed, events } = summarizeWith({
				...sdkRun([summary("running"), summary("completed")]),
				wait: async () => ({ status: "error", error: { message: "Disk full" } }),
			});

			await expect(completed).rejects.toThrow("Disk full");
			expect(events).toEqual([
				{ type: "summary", status: "running" },
				{ type: "summary", status: "error" },
			]);
		});

		it("cancels the run when the signal aborts", async () => {
			const cancelled = deferred();
			const cancellation = new AbortController();
			const run = {
				cancel: vi.fn(async () => cancelled.resolve()),
				async *stream() {
					yield summary("running");
					cancellation.abort();
					await cancelled.promise;
				},
				wait: async () => ({ status: "cancelled" }),
			};
			const { completed } = summarizeWith(run, { signal: cancellation.signal });

			await expect(completed).rejects.toThrow("Summarization was cancelled");
			expect(run.cancel).toHaveBeenCalledOnce();
		});

		it("cancels the run when its events cannot be reported", async () => {
			const run = sdkRun([summary("running")]);
			sdkMocks.agentResume.mockResolvedValue({
				...sdkAgent("agent-1"),
				summarize: vi.fn(async () => run),
			});

			await expect(
				new CursorSdkRunner("test-key", logger).summarizeChat({
					backendSessionId: "agent-1",
					workspace: "/tmp/project",
					onEvent: () => {
						throw new Error("client gone");
					},
				}),
			).rejects.toThrow("client gone");
			expect(run.cancel).toHaveBeenCalledOnce();
		});
	});

	describe("an interrupted turn", () => {
		const base = {
			workspace: "/tmp/project",
			backendSessionId: "agent-saved",
			prompt: "hello",
			newChatPromptPrefix: "<skills/>",
		};

		function sdkError(code: string, isRetryable = false) {
			return Object.assign(new Error(`Refused: ${code}`), { code, isRetryable });
		}

		function interruptedRun() {
			return {
				...sdkRun([assistantText("Working")]),
				wait: vi.fn(async () => ({
					status: "error",
					error: { message: "Connection lost", code: "unavailable" },
				})),
			};
		}

		function resumableAgent(agentId = "agent-saved") {
			return {
				...sdkAgent(agentId),
				resumeTurn: vi.fn(async (_options: Record<string, unknown>) => sdkRun()),
			};
		}

		it("continues after the agent was closed, with the options of the prompt", async () => {
			const first = resumableAgent();
			first.send.mockResolvedValue(interruptedRun() as never);
			const second = resumableAgent();
			const steer = vi.fn(async () => "complete_delivered");
			const steered = deferred();
			second.resumeTurn.mockResolvedValue({
				...sdkRun(),
				steer,
				async *stream() {
					await steered.promise;
					yield* [];
				},
			} as never);
			sdkMocks.agentResume.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
			const runner = new CursorSdkRunner("test-key", logger);
			const options: RunPromptOptions = {
				...base,
				modelId: "gpt-5.6",
				modeId: "plan",
				onToolApproval: async () => ({ approved: true }),
				onMcpElicitation: async () => "accept",
			};

			const interrupted = await runner.startPrompt(options).completed;
			await runner.closeChat("agent-saved");
			const resumed = runner.startPrompt({ ...options, resumeTurn: true });
			await expect(resumed.steer?.("also this")).resolves.toBe("complete_delivered");
			steered.resolve();

			expect(interrupted.resultEvent).toMatchObject({ is_error: true, resumable: true });
			await expect(resumed.completed).resolves.toMatchObject({ exitCode: 0 });
			expect(second.send).not.toHaveBeenCalled();
			expect(second.resumeTurn).toHaveBeenCalledExactlyOnceWith({
				model: { id: "gpt-5.6" },
				onDelta: expect.any(Function),
				local: {
					onToolApproval: expect.any(Function),
					onMcpElicitation: expect.any(Function),
				},
			});
		});

		it.each(["resume_nothing_saved", "resume_missing_last_run"])(
			"sends the prompt again with its prefix after %s",
			async (code) => {
				const agent = resumableAgent("agent-new");
				agent.send.mockResolvedValueOnce(interruptedRun() as never);
				agent.resumeTurn.mockRejectedValue(sdkError(code));
				sdkMocks.agentCreate.mockResolvedValue(agent);
				const runner = new CursorSdkRunner("test-key", logger);

				await runner.startPrompt({ ...base, backendSessionId: undefined }).completed;
				const result = await runner.startPrompt({
					...base,
					backendSessionId: "agent-new",
					resumeTurn: true,
				}).completed;

				expect(eventNames(result.events)).toEqual([
					"system:init",
					"system:prompt_resent",
					"result:success",
				]);
				expect(agent.send.mock.calls.map(([message]: unknown[]) => message)).toEqual([
					"<skills/>\n\nhello",
					"<skills/>\n\nhello",
				]);
				expect(agent.close).not.toHaveBeenCalled();
			},
		);

		it("sends no prefix after a turn that could be resumed", async () => {
			const agent = resumableAgent("agent-new");
			agent.send.mockResolvedValueOnce(interruptedRun() as never);
			agent.resumeTurn.mockResolvedValue(interruptedRun() as never);
			sdkMocks.agentCreate.mockResolvedValue(agent);
			const runner = new CursorSdkRunner("test-key", logger);
			const saved = { ...base, backendSessionId: "agent-new" };

			await runner.startPrompt({ ...base, backendSessionId: undefined }).completed;
			await runner.startPrompt({ ...saved, resumeTurn: true }).completed;
			await runner.startPrompt({ ...saved, prompt: "next" }).completed;

			expect(agent.send).toHaveBeenLastCalledWith("next", expect.anything());
		});

		it("ends the turn when its final answer was already saved", async () => {
			const agent = resumableAgent();
			agent.resumeTurn.mockRejectedValue(sdkError("resume_not_interrupted"));
			sdkMocks.agentResume.mockResolvedValue(agent);
			const runner = new CursorSdkRunner("test-key", logger);

			const result = await runner.startPrompt({ ...base, resumeTurn: true }).completed;

			expect(result.resultEvent).toMatchObject({
				subtype: "success",
				is_error: false,
				already_answered: true,
			});
			expect(agent.send).not.toHaveBeenCalled();
			expect(agent.close).not.toHaveBeenCalled();
		});

		it("stays resumable while another run keeps the agent busy", async () => {
			const agent = resumableAgent();
			agent.resumeTurn.mockRejectedValue(sdkError("agent_busy", true));
			sdkMocks.agentResume.mockResolvedValue(agent);
			const runner = new CursorSdkRunner("test-key", logger);

			const result = await runner.startPrompt({ ...base, resumeTurn: true }).completed;

			expect(result.resultEvent).toMatchObject({
				error_code: "agent_busy",
				retryable: true,
				resumable: true,
			});
			expect(agent.send).not.toHaveBeenCalled();
		});

		it("is not resumable when no run started or the run finished", async () => {
			const agent = resumableAgent();
			agent.send.mockRejectedValueOnce(sdkError("unavailable", true));
			const diagnostic = "Error: RetriableError: WritableIterable is closed";
			agent.send.mockResolvedValueOnce(sdkRun([assistantText(diagnostic)]));
			sdkMocks.agentResume.mockResolvedValue(agent);
			const runner = new CursorSdkRunner("test-key", logger);

			for (const subtype of ["error", "transport_error"]) {
				const { resultEvent } = await runner.startPrompt(base).completed;
				expect(resultEvent).toMatchObject({ subtype, is_error: true });
				expect(resultEvent).not.toHaveProperty("resumable");
			}
		});

		it("does not send the prompt when it is cancelled before the refusal", async () => {
			const agent = resumableAgent();
			const resuming = deferred();
			const refused = deferred();
			agent.resumeTurn.mockImplementation(async () => {
				resuming.resolve();
				await refused.promise;
				throw sdkError("resume_nothing_saved");
			});
			sdkMocks.agentResume.mockResolvedValue(agent);
			const runner = new CursorSdkRunner("test-key", logger);

			const run = runner.startPrompt({ ...base, resumeTurn: true });
			await resuming.promise;
			run.cancel();
			refused.resolve();

			await expect(run.completed).resolves.toMatchObject({
				resultEvent: { subtype: "cancelled" },
			});
			expect(agent.send).not.toHaveBeenCalled();
		});
	});

	it("asks for a browser step of an MCP server until the prompt ends", async () => {
		const handler = deferred<McpElicitationHandler>();
		const runEnds = deferred();
		sdkMocks.agentCreate.mockResolvedValue({
			agentId: "agent-real",
			close: vi.fn(),
			send: vi.fn(async (_: unknown, { local }: { local: { onMcpElicitation: never } }) => {
				handler.resolve(local.onMcpElicitation);
				return {
					...sdkRun(),
					async *stream() {
						yield toolCall({ name: "mcp" });
						await runEnds.promise;
					},
				};
			}),
		});
		const asked = vi.fn<NonNullable<RunPromptOptions["onMcpElicitation"]>>();
		asked.mockResolvedValueOnce("accept").mockImplementationOnce(async (_request, signal) => {
			runEnds.resolve();
			await new Promise((resolve) => signal.addEventListener("abort", resolve));
			return "decline";
		});
		const { completed } = new CursorSdkRunner("test-key", logger).startPrompt({
			workspace: "/tmp/project",
			prompt: "go",
			onMcpElicitation: asked,
		});
		const step = {
			serverName: "tracker",
			toolName: "list_issues",
			elicitationId: "e1",
			url: "https://tracker.example/connect",
			message: "Connect your account",
		};
		const elicit = await handler.promise;
		const sdkRequest = {
			...step,
			mode: "url",
			host: "tracker.example",
			toolCallId: "call-1",
		} as const;

		await expect(elicit(sdkRequest)).resolves.toEqual({ action: "accept" });
		await expect(elicit(sdkRequest)).resolves.toEqual({ action: "decline" });

		expect(asked).toHaveBeenCalledWith({ ...step, callId: "call-1" }, expect.any(AbortSignal));
		await completed;
	});

	describe("tool approval", () => {
		const shellRequest = {
			kind: "shell",
			toolCallId: "call-1",
			command: "rm x",
			workingDirectory: "/tmp/project",
		} as const;

		/** Starts a run whose stream the test controls, and returns the handler of the SDK. */
		async function startRun(options: Partial<RunPromptOptions>) {
			const started = deferred<ToolApprovalHandler>();
			const toolCallQueued = deferred();
			const runEnds = deferred();
			sdkMocks.agentCreate.mockResolvedValue({
				agentId: "agent-real",
				close: vi.fn(),
				send: vi.fn(async (_: unknown, { local }: { local: { onToolApproval: never } }) => {
					started.resolve(local.onToolApproval);
					return {
						...sdkRun(),
						async *stream() {
							await toolCallQueued.promise;
							yield toolCall();
							await runEnds.promise;
						},
					};
				}),
			});
			const { completed } = new CursorSdkRunner("test-key", logger).startPrompt({
				workspace: "/tmp/project",
				prompt: "go",
				...options,
			});
			return { completed, ask: await started.promise, toolCallQueued, runEnds };
		}

		it("asks after the tool call was reported and returns the decision", async () => {
			const order: string[] = [];
			const decisions: ToolApprovalDecision[] = [
				{ approved: true },
				{ approved: false, reason: "No" },
			];
			const run = await startRun({
				onEvent: ({ type }) => void order.push(type),
				onToolApproval: async ({ callId, args }) => {
					order.push(`approval:${callId}:${String(args.command)}`);
					return decisions.shift()!;
				},
			});
			const { signal } = new AbortController();

			const first = run.ask(shellRequest, { signal });
			run.toolCallQueued.resolve();

			await expect(first).resolves.toEqual({ kind: "approved" });
			await expect(run.ask(shellRequest, { signal })).resolves.toEqual({
				kind: "rejected",
				reason: "No",
			});
			expect(order).toEqual([
				"system",
				"tool_call",
				"approval:call-1:rm x",
				"approval:call-1:rm x",
			]);
			run.runEnds.resolve();
			await run.completed;
		});

		it("asks for a call that the run never reports, or that has no ID", async () => {
			const requests: ToolApprovalRequest[] = [];
			const run = await startRun({
				onToolApproval: async (request) => {
					requests.push(request);
					return { approved: true };
				},
			});
			const { signal } = new AbortController();
			const { toolCallId: _, ...withoutId } = shellRequest;

			await run.ask(withoutId, { signal });
			await withoutLongWaits(async () => {
				await run.ask({ ...shellRequest, toolCallId: "call-of-subagent" }, { signal });
			});

			expect(requests.map(({ callId }) => callId)).toEqual([undefined, "call-of-subagent"]);
			run.toolCallQueued.resolve();
			run.runEnds.resolve();
			await run.completed;
		});

		it("keeps no listeners of calls that the run never reports", async () => {
			const warnings: Error[] = [];
			const onWarning = (warning: Error) => warnings.push(warning);
			process.on("warning", onWarning);
			const run = await startRun({ onToolApproval: async () => ({ approved: true }) });
			const { signal } = new AbortController();

			await withoutLongWaits(async () => {
				await Promise.all(
					Array.from({ length: 12 }, async (_, index) => {
						await run.ask({ ...shellRequest, toolCallId: `sub-${index}` }, { signal });
					}),
				);
			});
			run.toolCallQueued.resolve();
			run.runEnds.resolve();
			await run.completed;
			process.off("warning", onWarning);

			expect(warnings).toEqual([]);
		});

		it.each(["the SDK aborts the request", "the prompt ends"])(
			"withdraws an open request when %s",
			async (cause) => {
				const asked = deferred<AbortSignal>();
				const run = await startRun({
					onToolApproval: async (_request, signal) => {
						asked.resolve(signal);
						await new Promise((resolve) => signal.addEventListener("abort", resolve));
						return { approved: false, reason: "Withdrawn" };
					},
				});
				const request = new AbortController();
				run.toolCallQueued.resolve();
				const answer = run.ask(shellRequest, { signal: request.signal });
				expect((await asked.promise).aborted).toBe(false);

				if (cause === "the prompt ends") {
					run.runEnds.resolve();
				} else {
					request.abort();
				}

				await expect(answer).resolves.toEqual({ kind: "rejected", reason: "Withdrawn" });
				run.runEnds.resolve();
				await run.completed;
			},
		);
	});
});
