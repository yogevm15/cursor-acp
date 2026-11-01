import type { McpServer } from "@agentclientprotocol/sdk";
import {
	Agent,
	Cursor,
	type AgentOptions,
	type McpServerConfig,
	type Run,
	type SDKAgent,
	type SDKMessage,
	type SendOptions,
} from "@cursor/sdk";
import { randomUUID } from "node:crypto";
import { applyCursorCliAttributionEnvironment } from "./cursor-cli-config.js";
import {
	sdkMessageToCursorStreamEvent,
	sdkRunResultToCursorResultEvent,
	sdkUsageToCursorUsageEvent,
} from "./cursor-sdk-event-adapter.js";
import { getCursorApiKey } from "./cursor-sdk-config.js";
import { buildLocalAgentOptions } from "./cursor-sdk-local-options.js";
import type {
	ChatCost,
	CursorPromptRun,
	CursorRunner,
	CursorStreamEvent,
	ForkChatOptions,
	RunPromptOptions,
	RunPromptResult,
} from "./cursor-runner.js";
import { forkLocalAgent, type OpenLocalAgentStore } from "./cursor-sdk-fork.js";
import { CursorTransportFailure } from "./cursor-transport-failure.js";
import { buildSdkModelSelection, ensureAutoModel } from "./model-id.js";
import type { CursorModelDescriptor } from "./slash-commands.js";
import { errorMessage, type Logger } from "./utils.js";

const PENDING_AGENT_PREFIX = "pending-";
const CANCELLATION_DRAIN_TIMEOUT_MS = 15_000;
const MODEL_LIST_TTL_MS = 30_000;
/** The SDK checks models against this JSON instead of the list it read when it started. */
const MODEL_CATALOG_ENV = "CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON";
const UNKNOWN_MODEL_ERROR = /Cannot use this model: (.+?)\. Available models:/;
/** A run of an earlier process that ended without a final status, for example after a kill. */
const STALE_ACTIVE_RUN_ERROR = /already has (?:an )?active run/i;

interface ManagedAgent {
	agent: SDKAgent;
	configKey: string;
	cwd: string;
}

interface PromptHooks {
	isCancelled: () => boolean;
	waitUntilCancelled: () => Promise<void>;
	setCancelRun: (cancel: () => Promise<void>) => void;
	/** Called with the run when it starts and with `undefined` when its stream has ended. */
	setSteerableRun: (run: Run | undefined) => void;
}

type ModelCatalogItem = Awaited<ReturnType<typeof Cursor.models.list>>[number];

/** The fields that the SDK model check reads; the full list is too large for the environment. */
function modelCatalogForValidation(models: ModelCatalogItem[]): string {
	return JSON.stringify(
		models.map((model) => ({
			id: model.id,
			...(model.aliases?.length ? { aliases: model.aliases } : {}),
			// Variants only decide Max Mode, so models without a Max Mode variant need none.
			...(model.variants?.some((variant) => variant.isMaxMode)
				? {
						variants: model.variants.map((variant) => ({
							params: variant.params,
							...(variant.isMaxMode ? { isMaxMode: true } : {}),
						})),
					}
				: {}),
		})),
	);
}

let modelCatalogOverrides = 0;

/** Sets the SDK model catalog only while `operation` runs, because tool processes inherit it. */
async function withModelCatalog<T>(catalog: string, operation: () => Promise<T>): Promise<T> {
	modelCatalogOverrides += 1;
	process.env[MODEL_CATALOG_ENV] = catalog;
	try {
		return await operation();
	} finally {
		modelCatalogOverrides -= 1;
		if (modelCatalogOverrides === 0) {
			delete process.env[MODEL_CATALOG_ENV];
		}
	}
}

type OperationOutcome<T> =
	| { cancelled: false; value: T }
	| { cancelled: true; settled: false }
	| { cancelled: true; settled: true; succeeded: false }
	| { cancelled: true; settled: true; succeeded: true; value: T };

function isPendingAgentId(agentId: string | undefined): agentId is string {
	return typeof agentId === "string" && agentId.startsWith(PENDING_AGENT_PREFIX);
}

function isResumableAgentId(agentId: string | undefined): agentId is string {
	return typeof agentId === "string" && agentId.length > 0 && !isPendingAgentId(agentId);
}

/** Reads the structured fields a thrown `CursorSdkError` carries. */
function sdkErrorDetails(error: unknown): {
	errorCode?: string;
	requestId?: string;
	retryable?: boolean;
} {
	if (typeof error !== "object" || error === null) {
		return {};
	}
	const { code, requestId, isRetryable } = error as Record<string, unknown>;
	return {
		...(typeof code === "string" ? { errorCode: code } : {}),
		...(typeof requestId === "string" ? { requestId } : {}),
		...(typeof isRetryable === "boolean" ? { retryable: isRetryable } : {}),
	};
}

function sdkMcpServers(
	servers: McpServer[] | undefined,
): Record<string, McpServerConfig> | undefined {
	if (!servers?.length) {
		return undefined;
	}

	const result: Record<string, McpServerConfig> = {};
	for (const server of servers) {
		if ("serverId" in server) {
			continue;
		}
		if ("url" in server) {
			result[server.name] = {
				type: server.type,
				url: server.url,
				headers: Object.fromEntries(server.headers.map(({ name, value }) => [name, value])),
			};
			continue;
		}
		result[server.name] = {
			type: "stdio",
			command: server.command,
			args: server.args,
			env: Object.fromEntries(server.env.map(({ name, value }) => [name, value])),
		};
	}
	return Object.keys(result).length > 0 ? result : undefined;
}

export class CursorSdkRunner implements CursorRunner {
	private readonly agents = new Map<string, ManagedAgent>();
	/** Set when the account cannot read usage cost, so later calls skip the request. */
	private costUnavailable = false;
	private modelList?: { models: Promise<CursorModelDescriptor[]>; listedAt: number };

	constructor(
		private readonly apiKey: string | undefined = getCursorApiKey(),
		private readonly logger: Logger = console,
		private readonly openStore?: OpenLocalAgentStore,
	) {}

	/** Sessions that open together, for example after an IDE restart, share one request. */
	async listModels(): Promise<CursorModelDescriptor[]> {
		const cached = this.modelList;
		if (cached && Date.now() - cached.listedAt < MODEL_LIST_TTL_MS) {
			return await cached.models;
		}
		const models = this.fetchModels();
		this.modelList = { models, listedAt: Date.now() };
		models.catch(() => {
			if (this.modelList?.models === models) {
				this.modelList = undefined;
			}
		});
		return await models;
	}

	private async fetchModels(): Promise<CursorModelDescriptor[]> {
		const models = await Cursor.models.list(this.apiKey ? { apiKey: this.apiKey } : undefined);
		return ensureAutoModel(
			models.map((model) => ({
				modelId: model.id,
				name: model.displayName?.trim() || model.id,
				...(model.parameters?.length
					? {
							parameters: model.parameters.map((parameter) => ({
								id: parameter.id,
								displayName: parameter.displayName,
								values: parameter.values.map((value) => ({
									value: value.value,
									displayName: value.displayName,
								})),
							})),
						}
					: {}),
				...(model.variants?.length
					? {
							variants: model.variants.map((variant) => ({
								params: variant.params,
								isDefault: variant.isDefault,
								...(variant.isMaxMode ? { isMaxMode: true } : {}),
							})),
						}
					: {}),
			})),
		);
	}

	async createChat(): Promise<string> {
		return `${PENDING_AGENT_PREFIX}${randomUUID()}`;
	}

	async forkChat(options: ForkChatOptions): Promise<string | undefined> {
		if (!isResumableAgentId(options.backendSessionId)) {
			return undefined;
		}
		return await forkLocalAgent({
			agentId: options.backendSessionId,
			sourceWorkspace: options.sourceWorkspace,
			workspace: options.workspace,
			...(this.openStore ? { openStore: this.openStore } : {}),
		});
	}

	async getChatCost(backendSessionId: string): Promise<ChatCost | undefined> {
		if (this.costUnavailable || !isResumableAgentId(backendSessionId)) {
			return undefined;
		}
		try {
			const { cost } = await Agent.getUsage(
				backendSessionId,
				this.apiKey ? { apiKey: this.apiKey } : undefined,
			);
			return cost && { chargedCents: cost.chargedCents, rawCostCents: cost.rawCostCents };
		} catch (error) {
			const { errorCode } = sdkErrorDetails(error);
			if (errorCode === "feature_unavailable") {
				this.costUnavailable = true;
				this.logger.warn?.("[cursor-acp] Usage cost is not available for this account");
				return undefined;
			}
			if (errorCode === "agent_not_found") {
				return undefined;
			}
			throw error;
		}
	}

	startPrompt(options: RunPromptOptions): CursorPromptRun {
		let cancelled = false;
		let cancelRun: (() => Promise<void>) | undefined;
		let steerableRun: Run | undefined;
		let runEnded = false;
		let resolveRunReady!: () => void;
		const runReady = new Promise<void>((resolve) => {
			resolveRunReady = resolve;
		});
		let resolveCancelled: (() => void) | undefined;
		const cancelledPromise = new Promise<void>((resolve) => {
			resolveCancelled = resolve;
		});
		const cancelActiveRun = () => {
			const cancel = cancelRun;
			cancelRun = undefined;
			if (cancel) {
				void cancel().catch((error: unknown) => {
					this.logger.error?.("[cursor-acp] SDK cancellation failed", error);
				});
			}
		};
		const endRun = () => {
			cancelRun = undefined;
			steerableRun = undefined;
			runEnded = true;
			resolveRunReady();
		};
		const completed = this.executePrompt(options, {
			isCancelled: () => cancelled,
			waitUntilCancelled: () => cancelledPromise,
			setCancelRun: (cancel) => {
				cancelRun = cancel;
				if (cancelled) {
					cancelActiveRun();
				}
			},
			setSteerableRun: (run) => {
				if (!run) {
					endRun();
					return;
				}
				steerableRun = run;
				resolveRunReady();
			},
		});
		void completed.then(endRun, endRun);

		return {
			completed,
			cancel: () => {
				if (cancelled) {
					return;
				}
				cancelled = true;
				resolveCancelled?.();
				cancelActiveRun();
			},
			steer: async (text) => {
				if (!steerableRun && !runEnded) {
					// Creating or resuming the SDK agent can take some seconds.
					await Promise.race([runReady, cancelledPromise]);
				}
				const run = steerableRun;
				if (cancelled || runEnded || !run?.steer) {
					return "revert_to_followup";
				}
				return await run.steer(text);
			},
		};
	}

	private async executePrompt(
		options: RunPromptOptions,
		hooks: PromptHooks,
	): Promise<RunPromptResult> {
		const events: CursorStreamEvent[] = [];
		let resultEvent: CursorStreamEvent | undefined;
		let stderr = "";
		let agent: SDKAgent | undefined;
		let startedRun: Run | undefined;
		const unfinishedToolCalls = new Map<string, Extract<SDKMessage, { type: "tool_call" }>>();
		let assistantReply = new CursorTransportFailure();
		let nextAssistantStartsSegment = true;
		const emit = async (event: CursorStreamEvent) => {
			events.push(event);
			if (event.type === "result") {
				resultEvent = event;
			}
			await options.onEvent?.(event);
		};

		try {
			const agentCompleted = this.resolveAgent(options);
			const agentOutcome = await Promise.race([
				agentCompleted.then((value) => ({ cancelled: false as const, value })),
				hooks.waitUntilCancelled().then(() => ({ cancelled: true as const })),
			]);
			if (agentOutcome.cancelled) {
				void agentCompleted
					.then((late) => this.retireAgent(late.agent))
					.catch(() => undefined);
				resultEvent = sdkRunResultToCursorResultEvent({ status: "cancelled" });
				await emit(resultEvent);
				return { events, resultEvent, stderr, exitCode: 0 };
			}
			agent = agentOutcome.value.agent;
			const { missingAgentId, created } = agentOutcome.value;
			await emit({
				type: "system",
				subtype: "init",
				session_id: agent.agentId,
				...(missingAgentId ? { missing_session_id: missingAgentId } : {}),
			});
			if (hooks.isCancelled()) {
				resultEvent = sdkRunResultToCursorResultEvent({ status: "cancelled" });
				await emit(resultEvent);
				return { events, resultEvent, stderr, exitCode: 0 };
			}

			const modelCallIds = new Set<string>();
			const mcpServers = sdkMcpServers(options.mcpServers);
			const sendOptions: SendOptions = {
				model: buildSdkModelSelection(
					options.modelId ?? "auto",
					options.modelCatalog,
					options.thinkingLevel,
					options.fastValue,
					options.contextValue,
				),
				onDelta: ({ update }) => {
					if (update.type === "tool-call-started") {
						modelCallIds.add(update.modelCallId);
					}
				},
				...(options.modeId === "plan" ? { mode: "plan" as const } : {}),
				...(mcpServers ? { mcpServers } : {}),
			};

			this.logger.log?.(
				"[cursor-acp] SDK prompt:",
				agent.agentId,
				options.workspace,
				options.modelId ?? "auto",
				options.modeId ?? "agent",
				this.agentConfig(options).autoReview ? "auto-review" : "run-everything",
			);

			const prompt =
				created && options.newChatPromptPrefix
					? `${options.newChatPromptPrefix}\n\n${options.prompt}`
					: options.prompt;
			const message = options.images?.length
				? { text: prompt, images: options.images }
				: prompt;
			const sendCompleted = this.send(agent, message, sendOptions);
			const sendOutcome = await this.completeOperation(sendCompleted, hooks, agent);
			if (sendOutcome.cancelled && (!sendOutcome.settled || !sendOutcome.succeeded)) {
				void sendCompleted.then((run) => run.cancel()).catch(() => undefined);
				resultEvent = sdkRunResultToCursorResultEvent({ status: "cancelled" });
				await emit(resultEvent);
				return { events, resultEvent, stderr, exitCode: 0 };
			}
			const run = sendOutcome.value;
			startedRun = run;
			hooks.setCancelRun(() => run.cancel());
			hooks.setSteerableRun(run);
			const streamCompleted = (async () => {
				for await (const message of run.stream()) {
					let duplicateRunningToolCall = false;
					if (message.type === "tool_call") {
						nextAssistantStartsSegment = true;
						if (message.status === "running") {
							duplicateRunningToolCall = unfinishedToolCalls.has(message.call_id);
							unfinishedToolCalls.set(message.call_id, message);
						} else {
							unfinishedToolCalls.delete(message.call_id);
						}
					} else if (message.type === "assistant") {
						if (nextAssistantStartsSegment) {
							assistantReply = new CursorTransportFailure();
							nextAssistantStartsSegment = false;
						}
						for (const content of message.message.content) {
							if (content.type === "text") {
								assistantReply.push(content.text);
							}
						}
					}
					if (duplicateRunningToolCall) {
						continue;
					}
					if (message.type === "usage") {
						// Tool-calling model calls plus the final reply call.
						await emit(
							sdkUsageToCursorUsageEvent(message.usage, modelCallIds.size + 1),
						);
						continue;
					}
					for (const adapted of sdkMessageToCursorStreamEvent(message)) {
						await emit(adapted);
					}
				}
			})();

			const streamOutcome = await this.completeOperation(streamCompleted, hooks, agent);
			hooks.setSteerableRun(undefined);
			if (streamOutcome.cancelled) {
				resultEvent = sdkRunResultToCursorResultEvent({ status: "cancelled" });
				await emit(resultEvent);
				return { events, resultEvent, stderr, exitCode: 0 };
			}

			if (hooks.isCancelled()) {
				resultEvent = sdkRunResultToCursorResultEvent({ status: "cancelled" });
			} else {
				const waitCompleted = run.wait();
				const waitOutcome = await this.completeOperation(waitCompleted, hooks, agent);
				if (waitOutcome.cancelled) {
					resultEvent = sdkRunResultToCursorResultEvent({ status: "cancelled" });
					await emit(resultEvent);
					return { events, resultEvent, stderr, exitCode: 0 };
				}
				const finished = waitOutcome.value;
				if (finished.status === "finished") {
					// Auto Review leaves a tool call that it stopped without a result.
					const message = this.agentConfig(options).autoReview
						? "Cursor Auto Review stopped this tool at the auto-approval boundary"
						: "The tool call ended without a result";
					for (const toolCall of unfinishedToolCalls.values()) {
						for (const adapted of sdkMessageToCursorStreamEvent({
							...toolCall,
							status: "error",
							result: { message },
						})) {
							await emit(adapted);
						}
					}
				}
				const transportFailure =
					finished.status === "finished" ? assistantReply.failure : undefined;
				if (transportFailure) {
					stderr = transportFailure;
					this.retireAgent(agent);
					resultEvent = {
						...sdkRunResultToCursorResultEvent({
							status: "error",
							errorText: transportFailure,
							requestId: finished.requestId ?? run.requestId,
						}),
						subtype: "transport_error",
					};
				} else {
					resultEvent = sdkRunResultToCursorResultEvent({
						status: finished.status,
						resultText: finished.result,
						errorText: finished.error?.message ?? finished.result,
						errorCode: finished.error?.code,
						requestId: finished.requestId ?? run.requestId,
					});
					stderr =
						finished.status === "error"
							? (finished.error?.message ?? finished.result ?? "")
							: "";
				}
			}
			if (resultEvent.is_error === true) {
				this.logRunFailure(options, agent.agentId, run.id, resultEvent);
			}
			await emit(resultEvent);
			return {
				events,
				resultEvent,
				stderr,
				exitCode: resultEvent.is_error === true ? 1 : 0,
			};
		} catch (error) {
			// The run goes on without a reader otherwise, for example when the client is gone.
			void startedRun?.cancel().catch(() => undefined);
			if (agent) {
				this.retireAgent(agent);
			}
			stderr = error instanceof Error ? error.message : String(error);
			resultEvent = sdkRunResultToCursorResultEvent(
				hooks.isCancelled()
					? { status: "cancelled" }
					: { status: "error", errorText: stderr, ...sdkErrorDetails(error) },
			);
			if (resultEvent.is_error === true) {
				this.logRunFailure(options, agent?.agentId, startedRun?.id, resultEvent, error);
			}
			try {
				await emit(resultEvent);
			} catch (emitError) {
				this.logger.error("[cursor-acp] Unable to report the failed run", emitError);
			}
			return { events, resultEvent, stderr, exitCode: hooks.isCancelled() ? 0 : 1 };
		}
	}

	private async completeOperation<T>(
		operation: Promise<T>,
		hooks: PromptHooks,
		agent: SDKAgent,
	): Promise<OperationOutcome<T>> {
		const first = await Promise.race([
			operation.then((value) => ({ completed: true as const, value })),
			hooks.waitUntilCancelled().then(() => ({ completed: false as const })),
		]);
		if (first.completed) {
			return { cancelled: false, value: first.value };
		}

		let timeout: ReturnType<typeof setTimeout> | undefined;
		const settled = await Promise.race([
			operation.then(
				(value) => ({ settled: true as const, succeeded: true as const, value }),
				() => ({ settled: true as const, succeeded: false as const }),
			),
			new Promise<{ settled: false }>((resolve) => {
				timeout = setTimeout(
					() => resolve({ settled: false }),
					CANCELLATION_DRAIN_TIMEOUT_MS,
				);
			}),
		]);
		if (timeout) {
			clearTimeout(timeout);
		}
		if (!settled.settled) {
			this.retireAgent(agent);
			void operation.catch(() => undefined);
		}
		return { cancelled: true, ...settled };
	}

	/** Leaves the raw failure on stderr; the ACP client usually shows only a summary. */
	private logRunFailure(
		options: RunPromptOptions,
		agentId: string | undefined,
		runId: string | undefined,
		resultEvent: CursorStreamEvent,
		cause?: unknown,
	): void {
		this.logger.error(
			"[cursor-acp] SDK run failed:",
			JSON.stringify({
				agentId,
				runId,
				requestId: resultEvent.request_id,
				model: options.modelId ?? "auto",
				subtype: resultEvent.subtype,
				code: resultEvent.error_code,
				retryable: resultEvent.retryable,
				message: resultEvent.result,
			}),
			...(cause === undefined ? [] : [cause]),
		);
	}

	/**
	 * Starts a run. A saved agent can still have a run that an earlier adapter process did
	 * not end, for example because the process was killed. The SDK then refuses every new
	 * run, so that run is expired. Prompts of one session never overlap, so the stale run
	 * is not a run of this process.
	 */
	private async send(
		agent: SDKAgent,
		message: Parameters<SDKAgent["send"]>[0],
		options: SendOptions,
	): Promise<Run> {
		return await this.withCurrentModelCatalog(async () => {
			try {
				return await agent.send(message, options);
			} catch (error) {
				if (!STALE_ACTIVE_RUN_ERROR.test(errorMessage(error))) {
					throw error;
				}
				this.logger.warn?.(
					"[cursor-acp] Expiring a run of the Cursor agent that did not end",
					agent.agentId,
				);
				return await agent.send(message, {
					...options,
					local: { ...options.local, force: true },
				});
			}
		});
	}

	/**
	 * The SDK checks the model against a model list that it gets once per process, so a
	 * model that Cursor adds later fails until the adapter restarts. When the current list
	 * has the model, the operation runs again with that list.
	 */
	private async withCurrentModelCatalog<T>(operation: () => Promise<T>): Promise<T> {
		try {
			return await operation();
		} catch (error) {
			const modelId = UNKNOWN_MODEL_ERROR.exec(errorMessage(error))?.[1];
			if (!modelId || (process.env[MODEL_CATALOG_ENV] && modelCatalogOverrides === 0)) {
				throw error;
			}
			let models: ModelCatalogItem[];
			try {
				models = await Cursor.models.list(
					this.apiKey ? { apiKey: this.apiKey } : undefined,
				);
			} catch {
				throw error;
			}
			if (!models.some((model) => model.id === modelId || model.aliases?.includes(modelId))) {
				throw error;
			}
			this.logger.warn?.(
				`[cursor-acp] The SDK model list is out of date; checking ${modelId} against the current list`,
			);
			return await withModelCatalog(modelCatalogForValidation(models), operation);
		}
	}

	async closeChat(backendSessionId: string): Promise<void> {
		const managed = this.agents.get(backendSessionId);
		if (managed) {
			this.retireAgent(managed.agent);
		}
	}

	async dispose(): Promise<void> {
		for (const agent of Array.from(this.agents.values(), (managed) => managed.agent)) {
			this.retireAgent(agent);
		}
	}

	private retireAgent(agent: SDKAgent): void {
		for (const [agentId, managed] of this.agents) {
			if (managed.agent !== agent) {
				continue;
			}
			this.agents.delete(agentId);
			try {
				agent.close();
			} catch (error) {
				this.logger.error?.("[cursor-acp] Failed to close unusable SDK agent", error);
			}
			return;
		}
	}

	private agentConfig(options: RunPromptOptions) {
		// The SDK has no approval callback. Smart Auto fails closed; an ACP-approved retry
		// deliberately resumes with Auto-review disabled for that one whole-turn retry.
		const autoReview = options.reviewPolicy !== "run-everything";
		const ask = options.modeId === "ask";
		return {
			autoReview,
			ask,
			key: JSON.stringify({ autoReview, ask, roots: options.workspaceRoots ?? [] }),
		};
	}

	private agentOptions(options: RunPromptOptions): AgentOptions {
		applyCursorCliAttributionEnvironment(options.workspace);
		const config = this.agentConfig(options);
		const mcpServers = sdkMcpServers(options.mcpServers);
		return {
			...(this.apiKey ? { apiKey: this.apiKey } : {}),
			model: buildSdkModelSelection(
				options.modelId ?? "auto",
				options.modelCatalog,
				options.thinkingLevel,
				options.fastValue,
				options.contextValue,
			),
			local: buildLocalAgentOptions(
				options.workspace,
				config.autoReview,
				options.workspaceRoots,
			),
			...(config.ask ? { tools: [] } : {}),
			...(mcpServers ? { mcpServers } : {}),
		};
	}

	/**
	 * `created` is true when a new SDK agent was made. `missingAgentId` is set when the
	 * requested agent was not found and a new one was made.
	 */
	private async resolveAgent(
		options: RunPromptOptions,
	): Promise<{ agent: SDKAgent; created: boolean; missingAgentId?: string }> {
		const backendSessionId = options.backendSessionId;
		const configKey = this.agentConfig(options).key;
		let missingAgentId: string | undefined;
		if (backendSessionId) {
			const cached = this.agents.get(backendSessionId);
			if (cached && cached.cwd === options.workspace && cached.configKey === configKey) {
				return { agent: cached.agent, created: false };
			}
			if (cached) {
				cached.agent.close();
				this.agents.delete(backendSessionId);
			}

			if (isResumableAgentId(backendSessionId)) {
				try {
					const agent = await this.withCurrentModelCatalog(
						async () =>
							await Agent.resume(backendSessionId, this.agentOptions(options)),
					);
					this.agents.set(backendSessionId, {
						agent,
						cwd: options.workspace,
						configKey,
					});
					return { agent, created: false };
				} catch (error) {
					if (sdkErrorDetails(error).errorCode !== "agent_not_found") {
						throw error;
					}
					this.logger.warn?.(
						"[cursor-acp] Saved SDK agent not found; creating a new agent",
						backendSessionId,
					);
					missingAgentId = backendSessionId;
				}
			}
		}

		const agent = await this.withCurrentModelCatalog(
			async () => await Agent.create(this.agentOptions(options)),
		);
		if (backendSessionId) {
			this.agents.delete(backendSessionId);
		}
		this.agents.set(agent.agentId, { agent, cwd: options.workspace, configKey });
		return { agent, created: true, ...(missingAgentId ? { missingAgentId } : {}) };
	}
}
