import { client as createClientApp, methods } from "@agentclientprotocol/sdk/unstable";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CursorAuthClient } from "../auth.js";
import { CursorAcpAgent } from "../cursor-acp-agent.js";
import type { CursorRunner } from "../cursor-runner.js";
import { createCursorAcpApp, runAcp } from "../run-acp.js";
import { successResult, useTempConfigDir } from "./agent-test-harness.js";
import { noopLogger } from "./test-support.js";

useTempConfigDir();

describe("createCursorAcpApp", () => {
	it("rejects a second connection and keeps the first one", async () => {
		const onAgentCreated = vi.fn();
		const app = createCursorAcpApp({ logger: noopLogger }, onAgentCreated);
		const initialize = { protocolVersion: 1, clientCapabilities: {} };

		await createClientApp().connectWith(app, async (peer) => {
			expect(() => createClientApp().connect(app)).toThrow(/supports one connection/);
			await expect(peer.request(methods.agent.initialize, initialize)).resolves.toMatchObject(
				{ protocolVersion: 1 },
			);
		});
		expect(onAgentCreated).toHaveBeenCalledOnce();
	});
});

it("ends the prompt when the session closes while a permission request is open", async () => {
	const runner: CursorRunner = {
		listModels: async () => [],
		createChat: async () => "pending-1",
		startPrompt: ({ onToolApproval }) => ({
			completed: (async () => {
				await onToolApproval?.(
					{ toolName: "shell", args: { command: "rm a.txt" } },
					new AbortController().signal,
				);
				return successResult();
			})(),
			cancel: () => {},
		}),
	};
	const auth = {
		status: async () => ({ loggedIn: true as const, account: "u@e", raw: "" }),
	} as CursorAuthClient;
	let withdrawn: AbortSignal | undefined;
	const client = createClientApp()
		.onNotification(methods.client.session.update, () => {})
		.onRequest(methods.client.session.requestPermission, async ({ signal }) => {
			withdrawn = signal;
			return await new Promise<never>(() => {});
		});

	await client.connectWith(
		createCursorAcpApp({ runner, auth, logger: noopLogger }),
		async (peer) => {
			await peer.request(methods.agent.initialize, {
				protocolVersion: 1,
				clientCapabilities: {},
			});
			const { sessionId } = await peer.request(methods.agent.session.new, {
				cwd: "/tmp/project",
				mcpServers: [],
			});
			const turn = peer.request(methods.agent.session.prompt, {
				sessionId,
				prompt: [{ type: "text", text: "clean up" }],
			});
			await vi.waitFor(() => expect(withdrawn).toBeDefined());

			await peer.request(methods.agent.session.close, { sessionId });
			await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
			await vi.waitFor(() => expect(withdrawn?.aborted).toBe(true));
		},
	);
});

it("forwards the browser step of an MCP server to the client", async () => {
	const answers: unknown[] = [];
	const runner: CursorRunner = {
		listModels: async () => [],
		createChat: async () => "pending-1",
		startPrompt: ({ onMcpElicitation }) => ({
			completed: (async () => {
				answers.push(
					await onMcpElicitation?.(
						{
							callId: "call-1",
							serverName: "tracker",
							elicitationId: "e1",
							url: "https://tracker.example/connect",
							message: "Connect your account",
						},
						new AbortController().signal,
					),
				);
				return successResult();
			})(),
			cancel: () => {},
		}),
	};
	const auth = {
		status: async () => ({ loggedIn: true as const, account: "u@e", raw: "" }),
	} as CursorAuthClient;
	const received: unknown[] = [];
	const client = createClientApp()
		.onNotification(methods.client.session.update, () => {})
		.onRequest(methods.client.elicitation.create, ({ params }) => {
			received.push(params);
			return { action: "accept" };
		})
		.onRequest(methods.client.session.requestPermission, ({ params }) => ({
			outcome: { outcome: "selected", optionId: params.options[0]!.optionId },
		}))
		.onNotification(methods.client.elicitation.complete, ({ params }) => {
			received.push(params);
		});

	await client.connectWith(
		createCursorAcpApp({ runner, auth, logger: noopLogger }),
		async (peer) => {
			await peer.request(methods.agent.initialize, {
				protocolVersion: 1,
				clientCapabilities: { elicitation: { url: {} } },
			});
			const { sessionId } = await peer.request(methods.agent.session.new, {
				cwd: "/tmp/project",
				mcpServers: [],
			});
			await peer.request(methods.agent.session.prompt, {
				sessionId,
				prompt: [{ type: "text", text: "list my issues" }],
			});
		},
	);

	expect(answers).toEqual(["accept"]);
	expect(received).toMatchObject([{ mode: "url", elicitationId: "e1" }, { elicitationId: "e1" }]);
});

describe("runAcp", () => {
	afterEach(() => {
		vi.restoreAllMocks();
	});

	it("disposes the agent before it exits when stdout breaks", async () => {
		const stdout = new PassThrough();
		vi.spyOn(process, "stdin", "get").mockReturnValue(
			new PassThrough() as unknown as typeof process.stdin,
		);
		vi.spyOn(process, "stdout", "get").mockReturnValue(
			stdout as unknown as typeof process.stdout,
		);
		vi.spyOn(process, "once").mockReturnValue(process);
		const exit = vi.spyOn(process, "exit").mockImplementation((() => {}) as never);
		let finishDispose = () => {};
		const dispose = vi
			.spyOn(CursorAcpAgent.prototype, "dispose")
			.mockReturnValue(new Promise((resolve) => (finishDispose = resolve)));

		runAcp();
		stdout.emit("error", new Error("write EPIPE"));
		stdout.emit("error", new Error("write EPIPE"));

		expect(dispose).toHaveBeenCalledOnce();
		expect(exit).not.toHaveBeenCalled();
		finishDispose();
		await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
	});
});
