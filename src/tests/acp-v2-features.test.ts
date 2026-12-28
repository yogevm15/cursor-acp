import {
	client as createClientApp,
	methods,
	type SessionNotification,
} from "@agentclientprotocol/sdk/unstable";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CursorAcpAgent } from "../cursor-acp-agent.js";
import type { CursorRunner, CursorStreamEvent } from "../cursor-runner.js";
import { createCursorAcpApp } from "../run-acp.js";
import { findSessionFile, listSessions, sessionFilePath } from "../session-storage.js";
import {
	initRequest,
	newSessionRequest,
	noopLogger,
	type TestCursorAcpClient,
} from "./test-support.js";

function createTestClient(): TestCursorAcpClient {
	return {
		updates: [],
		permissionCalls: [],
		async sessionUpdate(params) {
			this.updates.push(params);
		},
		async authStatusUpdate() {},
		async requestPermission(params) {
			this.permissionCalls.push(params);
			return { outcome: { outcome: "cancelled" } };
		},
		async createElicitation() {
			return { action: "cancel" };
		},
		async completeElicitation() {},
		async readTextFile() {
			return { content: "" };
		},
		async writeTextFile() {
			return {};
		},
		async extMethod() {
			return {};
		},
		async extNotification() {},
	};
}

function createAuth(initialLoggedIn = true) {
	let loggedIn = initialLoggedIn;
	return {
		async status() {
			return loggedIn
				? { loggedIn: true as const, account: "dev@example.com", raw: "SDK login active" }
				: { loggedIn: false as const, raw: "Not logged in" };
		},
		async login() {
			loggedIn = true;
			return { code: 0, stdout: "Logged in as dev@example.com", stderr: "" };
		},
		async logout() {
			loggedIn = false;
			return { code: 0, stdout: "Logged out", stderr: "" };
		},
		async ensureLoggedIn() {
			loggedIn = true;
			return { loggedIn: true as const, account: "dev@example.com", raw: "SDK login active" };
		},
	};
}

describe("ACP and Cursor SDK features", () => {
	let tempDir: string;
	let originalConfigDir: string | undefined;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-acp-v2-"));
		originalConfigDir = process.env.CURSOR_ACP_CONFIG_DIR;
		process.env.CURSOR_ACP_CONFIG_DIR = tempDir;
	});

	afterEach(() => {
		if (originalConfigDir === undefined) {
			delete process.env.CURSOR_ACP_CONFIG_DIR;
		} else {
			process.env.CURSOR_ACP_CONFIG_DIR = originalConfigDir;
		}
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	it("wires initialize, auth/status, logout, session/options, initial configOptions, status, title, and delete over ACP AgentApp", async () => {
		const deleteChat = vi.fn(async () => undefined);
		const runner: CursorRunner = {
			async listModels() {
				return [
					{ modelId: "auto", name: "Auto" },
					{
						modelId: "claude-4.5-sonnet",
						name: "Claude 4.5 Sonnet",
						parameters: [
							{
								id: "context",
								displayName: "Context",
								values: [
									{ value: "200k", displayName: "200k" },
									{ value: "1m", displayName: "1M" },
								],
							},
						],
					},
				];
			},
			async createChat() {
				return "agent-chat-1";
			},
			startPrompt(options) {
				const completed = (async () => {
					await options.onEvent?.({
						type: "system",
						subtype: "init",
						session_id: "agent-chat-1",
					});
					await options.onEvent?.({
						type: "assistant",
						message: { role: "assistant", content: [{ type: "text", text: "Hi!" }] },
					});
					const resultEvent: CursorStreamEvent = {
						type: "result",
						subtype: "success",
						is_error: false,
						result: "Hi!",
					};
					await options.onEvent?.(resultEvent);
					return { events: [resultEvent], resultEvent, stderr: "", exitCode: 0 };
				})();
				return { completed, cancel() {} };
			},
			deleteChat,
		};

		const updates: SessionNotification[] = [];
		const agentApp = createCursorAcpApp({ runner, auth: createAuth(true), logger: noopLogger });
		const authStates: string[] = [];
		const clientApp = createClientApp()
			.onNotification(methods.client.session.update, ({ params }) => {
				updates.push(params);
			})
			.onNotification(methods.client.auth.statusUpdate, ({ params }) => {
				authStates.push(params.state);
			});

		await clientApp.connectWith(agentApp, async (peer) => {
			const init = await peer.request(methods.agent.initialize, {
				protocolVersion: 1,
				clientCapabilities: {},
			});
			expect(init.agentCapabilities?.auth).toEqual({ status: {}, logout: {} });
			expect(init.agentCapabilities?.sessionCapabilities).toMatchObject({
				delete: {},
				status: {},
				options: {},
				title: {},
			});

			const authBefore = await peer.request(methods.agent.auth.status, {});
			expect(authBefore).toMatchObject({
				state: "authenticated",
				accounts: [{ label: "dev@example.com", email: "dev@example.com", active: true }],
			});

			const preview = await peer.request(methods.agent.session.options, { cwd: tempDir });
			expect(preview.modes?.currentModeId).toBe("auto-review");
			expect(preview.configOptions?.find((o) => o.id === "model")).toBeDefined();

			// New session with initial configOptions (disallowed model value ignored, valid mode applied).
			const created = await peer.request(methods.agent.session.new, {
				cwd: tempDir,
				mcpServers: [],
				configOptions: [
					{ configId: "mode", value: "yolo" },
					{ configId: "model", value: "claude-4.5-sonnet" },
					{ configId: "context", value: "1m" },
					{ configId: "unknown_id", value: "ignored" },
				],
			});
			expect(created.modes?.currentModeId).toBe("yolo");
			expect(created.configOptions?.find((o) => o.id === "model")).toMatchObject({
				currentValue: "claude-4.5-sonnet",
			});
			expect(created.configOptions?.find((o) => o.id === "context")).toMatchObject({
				currentValue: "1m",
			});

			await peer.request(methods.agent.session.prompt, {
				sessionId: created.sessionId,
				prompt: [{ type: "text", text: "Hello" }],
			});

			expect(
				await peer.request(methods.agent.session.status, { sessionId: created.sessionId }),
			).toEqual({ status: "open" });

			const titled = await peer.request(methods.agent.session.setTitle, {
				sessionId: created.sessionId,
				title: "  My Custom Session  ",
			});
			expect(titled).toEqual({ title: "My Custom Session" });
			expect(updates.some((u) => u.update.sessionUpdate === "session_info_update")).toBe(
				true,
			);

			const listed = await peer.request(methods.agent.session.list, { cwd: tempDir });
			expect(listed.sessions.find((s) => s.sessionId === created.sessionId)?.title).toBe(
				"My Custom Session",
			);

			// Close transitions status from open -> saved.
			await peer.request(methods.agent.session.close, { sessionId: created.sessionId });
			expect(
				await peer.request(methods.agent.session.status, { sessionId: created.sessionId }),
			).toEqual({ status: "saved" });

			// Delete removes local history and deletes the SDK agent.
			await peer.request(methods.agent.session.delete, { sessionId: created.sessionId });
			expect(deleteChat).toHaveBeenCalledWith("agent-chat-1", tempDir);
			expect(await findSessionFile(created.sessionId, tempDir)).toBeNull();
			expect(await listSessions(tempDir)).toEqual([]);

			await expect(
				peer.request(methods.agent.session.status, { sessionId: created.sessionId }),
			).rejects.toMatchObject({ code: -32002 });

			await peer.request(methods.agent.logout, {});
			await vi.waitFor(() => expect(authStates).toEqual(["unauthenticated"]));
			expect(await peer.request(methods.agent.auth.status, {})).toEqual({
				state: "unauthenticated",
			});
		});
	});

	it("emits live exact context usage and compaction_update / compaction_summary_chunk on /summarize", async () => {
		const summarizeChat = vi.fn(
			async (opts: { onEvent?: (e: CursorStreamEvent) => Promise<void> | void }) => {
				await opts.onEvent?.({ type: "summary", status: "running" });
				await opts.onEvent?.({ type: "summary_text", text: "Key decisions kept." });
				await opts.onEvent?.({ type: "summary", status: "completed" });
				return { summary: "Key decisions kept." };
			},
		);
		const runner: CursorRunner = {
			async listModels() {
				return [
					{
						modelId: "claude-4.5-sonnet",
						name: "Claude 4.5 Sonnet",
						parameters: [
							{
								id: "context",
								displayName: "Context",
								values: [{ value: "200k", displayName: "200k" }],
							},
						],
					},
				];
			},
			async createChat() {
				return "agent-sum-1";
			},
			startPrompt(options) {
				const completed = (async () => {
					await options.onEvent?.({
						type: "system",
						subtype: "init",
						session_id: "agent-sum-1",
					});
					await options.onEvent?.({
						type: "usage",
						usage: {
							inputTokens: 41_000,
							outputTokens: 1_000,
							cacheReadTokens: 20_000,
							cacheWriteTokens: 0,
						},
						context_tokens: 42_000,
					});
					await options.onEvent?.({
						type: "usage",
						usage: {
							inputTokens: 45_000,
							outputTokens: 500,
							cacheReadTokens: 41_000,
							cacheWriteTokens: 0,
						},
						context_tokens: 45_500,
					});
					const resultEvent: CursorStreamEvent = {
						type: "result",
						subtype: "success",
						is_error: false,
						result: "ok",
					};
					await options.onEvent?.(resultEvent);
					return { events: [resultEvent], resultEvent, stderr: "", exitCode: 0 };
				})();
				return { completed, cancel() {} };
			},
			summarizeChat,
		};

		const client = createTestClient();
		const agent = new CursorAcpAgent(client, {
			runner,
			auth: createAuth(true),
			logger: noopLogger,
			costRefreshDelaysMs: [],
		});
		await agent.initialize(
			initRequest({
				clientCapabilities: {
					session: { compaction: {}, notices: {} },
				},
			}),
		);
		const created = await agent.newSession(
			newSessionRequest({ cwd: tempDir, model: "claude-4.5-sonnet" }),
		);

		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "Analyze" }],
		});

		const usageUpdates = client.updates
			.map((u) => u.update)
			.filter((u) => u.sessionUpdate === "usage_update");
		expect(usageUpdates.map((u) => ({ used: u.used, size: u.size }))).toEqual([
			{ used: 42_000, size: 200_000 },
			{ used: 45_500, size: 200_000 },
		]);

		client.updates.length = 0;
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/compact" }],
		});

		expect(summarizeChat).toHaveBeenCalledOnce();
		const updates = client.updates.map((u) => u.update);
		expect(updates.map((u) => u.sessionUpdate)).toEqual([
			"compaction_update",
			"compaction_summary_chunk",
			"compaction_update",
			"agent_message_chunk",
		]);
		expect(updates[0]).toMatchObject({
			sessionUpdate: "compaction_update",
			status: "in_progress",
		});
		expect(updates[1]).toMatchObject({
			sessionUpdate: "compaction_summary_chunk",
			content: { type: "text", text: "Key decisions kept." },
		});
		expect(updates[2]).toMatchObject({
			sessionUpdate: "compaction_update",
			status: "completed",
		});
	});

	it("emits config_option_update and current_mode_update on /mode and /model slash commands", async () => {
		const runner: CursorRunner = {
			async listModels() {
				return [
					{ modelId: "auto", name: "Auto" },
					{ modelId: "gpt-5.2", name: "GPT-5.2" },
				];
			},
			async createChat() {
				return "agent-1";
			},
			startPrompt() {
				throw new Error("should not run prompt for slash command");
			},
		};
		const client = createTestClient();
		const agent = new CursorAcpAgent(client, {
			runner,
			auth: createAuth(true),
			logger: noopLogger,
			costRefreshDelaysMs: [],
		});
		await agent.initialize(initRequest());
		const created = await agent.newSession(newSessionRequest({ cwd: tempDir }));

		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/mode yolo" }],
		});
		expect(client.updates.map((u) => u.update.sessionUpdate)).toContain("current_mode_update");
		expect(client.updates.map((u) => u.update.sessionUpdate)).toContain("config_option_update");

		client.updates.length = 0;
		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "/model gpt-5.2" }],
		});
		expect(client.updates.map((u) => u.update.sessionUpdate)).toContain("config_option_update");
		expect(fs.existsSync(sessionFilePath(tempDir, created.sessionId))).toBe(true);
	});

	it("supersedes earlier pending cost refreshes and recovers from transient cost read errors", async () => {
		let calls = 0;
		const getChatCost = vi.fn(async () => {
			calls += 1;
			if (calls === 1) {
				throw new Error("temporary failure");
			}
			return { chargedCents: 12, rawCostCents: 25 };
		});
		const runner: CursorRunner = {
			async listModels() {
				return [{ modelId: "auto", name: "Auto" }];
			},
			async createChat() {
				return "agent-cost-1";
			},
			startPrompt(options) {
				const completed = (async () => {
					await options.onEvent?.({
						type: "system",
						subtype: "init",
						session_id: "agent-cost-1",
					});
					const resultEvent: CursorStreamEvent = {
						type: "result",
						subtype: "success",
						is_error: false,
						result: "ok",
					};
					await options.onEvent?.(resultEvent);
					return { events: [resultEvent], resultEvent, stderr: "", exitCode: 0 };
				})();
				return { completed, cancel() {} };
			},
			getChatCost,
		};

		const client = createTestClient();
		const agent = new CursorAcpAgent(client, {
			runner,
			auth: createAuth(true),
			logger: noopLogger,
			costRefreshDelaysMs: [0, 15],
		});
		await agent.initialize(initRequest());
		const created = await agent.newSession(newSessionRequest({ cwd: tempDir }));

		await agent.prompt({
			sessionId: created.sessionId,
			prompt: [{ type: "text", text: "first" }],
		});

		await vi.waitFor(() => {
			expect(client.updates[client.updates.length - 1]?.update).toMatchObject({
				sessionUpdate: "usage_update",
				cost: { amount: 0.12, currency: "USD", _meta: { rawCostUsd: 0.25 } },
			});
		});
		expect(getChatCost).toHaveBeenCalledTimes(2);
	});
});
