import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import {
	Agent,
	Cursor,
	type AgentOptions,
	type McpElicitationHandler,
	type McpServerConfig,
	type Run,
	type RunResult,
	type SDKAgent,
	type SDKConnectionState,
	type SDKSummaryMessage,
	type SendOptions,
	type ToolApprovalHandler,
} from "@cursor/sdk";
import { randomUUID } from "node:crypto";
import { failureFromResultEvent, sdkErrorDetails } from "./cursor-run-failure.js";
import type {
	ChatCost,
	CursorPromptRun,
	CursorRunner,
	CursorStreamEvent,
	ForkChatOptions,
	RunPromptOptions,
	RunPromptResult,
	SummarizeChatOptions,
	SummarizeChatResult,
} from "./cursor-runner.js";
import {
	sdkMessageToCursorStreamEvent,
	sdkRunResultToCursorResultEvent,
	toolApprovalRequestFromSdk,
} from "./cursor-sdk-event-adapter.js";
import { forkLocalAgent, type OpenLocalAgentStore } from "./cursor-sdk-fork.js";
import { buildLocalAgentOptions } from "./cursor-sdk-local-options.js";
import { SdkRunOutput } from "./cursor-sdk-run.js";
import { buildSdkModelSelection, ensureAutoModel } from "./model-id.js";
import type { CursorModelDescriptor } from "./model-types.js";
import { errorMessage, type Logger } from "./utils.js";

export const PENDING_AGENT_PREFIX = "pending-";
const CANCELLATION_DRAIN_TIMEOUT_MS = 15_000;
const MODEL_LIST_TTL_MS = 30_000;
/** The SDK checks models against this JSON instead of the list that it keeps in memory. */
const MODEL_CATALOG_ENV = "CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON";
const UNKNOWN_MODEL_ERROR = /Cannot use this model: (.+?)\. Available models:/;

const SUMMARIZE_CANCELLED = "Summarization was cancelled";

interface SummaryProgress {
	/** The last status that the stream gave. */
	status?: SDKSummaryMessage["status"];
	fallback: boolean;
	/** Held back, because the text comes with the result and must be reported before it. */
	completedEvent?: CursorStreamEvent;
}

/** What the runner needs to open the agent of a chat. */
type AgentSettings = Omit<RunPromptOptions, "prompt">;

/** An open SDK agent, stored under its `agentId`. */
interface ManagedAgent {
	agent: SDKAgent;
	configKey: string;
	cwd: string;
	/** The `credentialsVersion` of the runner when the agent was opened. */
	credentialsVersion: number;
	/** Whether a prompt or a summarization uses the agent now. */
	busy: boolean;
	onConnectionStateChange?: (state: SDKConnectionState) => void;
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
							// The SDK skips variants without a name.
							displayName: variant.displayName,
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

/** Asks after the tool call was reported, because a client changes the call that it shows. */
function sdkApprovalHandler(
	onToolApproval: NonNullable<RunPromptOptions["onToolApproval"]>,
	output: SdkRunOutput,
): ToolApprovalHandler {
	return async (request, context) => {
		// A subagent in the background can ask after the prompt has ended.
		const signal = AbortSignal.any([context.signal, output.closedSignal]);
		if (request.toolCallId) {
			await output.toolCallAnnounced(request.toolCallId, signal);
		}
		const decision = await onToolApproval(toolApprovalRequestFromSdk(request), signal);
		return decision.approved
			? { kind: "approved" }
			: { kind: "rejected", reason: decision.reason };
	};
}

function sdkElicitationHandler(
	onMcpElicitation: NonNullable<RunPromptOptions["onMcpElicitation"]>,
	output: SdkRunOutput,
): McpElicitationHandler {
	return async ({ serverName, toolCallId, toolName, elicitationId, url, message }) => {
		const signal = output.closedSignal;
		await output.toolCallAnnounced(toolCallId, signal);
		const action = await onMcpElicitation(
			{ callId: toolCallId, serverName, toolName, elicitationId, url, message },
			signal,
		);
		return { action };
	};
}

/** Whether the ID stands for a chat that has no SDK agent yet. */
export function isPendingAgentId(agentId: string | undefined): boolean {
	return agentId?.startsWith(PENDING_AGENT_PREFIX) ?? false;
}

function isResumableAgentId(agentId: string | undefined): agentId is string {
	return Boolean(agentId) && !isPendingAgentId(agentId);
}

async function whenAborted(signal: AbortSignal): Promise<undefined> {
	if (!signal.aborted) {
		await new Promise((resolve) => {
			signal.addEventListener("abort", resolve, { once: true });
		});
	}
	return undefined;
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
	/** New agents whose saved conversation may not have `newChatPromptPrefix` yet. */
	private readonly agentsWithoutPrefix = new Set<string>();
	/** Changes with a login or logout, because an SDK agent keeps the key it was opened with. */
	private credentialsVersion = 0;
	/** Set when the account cannot read usage cost, so later calls skip the request. */
	private costUnavailable = false;
	private modelList?: { models: Promise<CursorModelDescriptor[]>; listedAt: number };

	constructor(
		/** Without a key, the SDK uses the environment or the stored login. */
		private readonly apiKey?: string,
		private readonly logger: Logger = console,
		private readonly openStore?: OpenLocalAgentStore,
		private readonly cancellationDrainTimeoutMs: number = CANCELLATION_DRAIN_TIMEOUT_MS,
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
				...(model.aliases?.length ? { aliases: model.aliases } : {}),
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

	async deleteChat(backendSessionId: string, workspace: string): Promise<void> {
		await this.closeChat(backendSessionId);
		this.agentsWithoutPrefix.delete(backendSessionId);
		if (!isResumableAgentId(backendSessionId)) {
			return;
		}
		try {
			await Agent.delete(backendSessionId, {
				cwd: workspace,
				...(this.apiKey ? { apiKey: this.apiKey } : {}),
			});
		} catch (error) {
			if (sdkErrorDetails(error).code === "agent_not_found") {
				return;
			}
			throw error;
		}
	}

	async summarizeChat(options: SummarizeChatOptions): Promise<SummarizeChatResult> {
		if (!isResumableAgentId(options.backendSessionId)) {
			throw new Error("No saved conversation to summarize yet.");
		}
		const signal = options.signal ?? new AbortController().signal;
		const managed = await Promise.race([
			this.resumeAgent(options.backendSessionId, options, signal),
			whenAborted(signal),
		]);
		if (!managed) {
			throw new Error(SUMMARIZE_CANCELLED);
		}
		const output = new SdkRunOutput(options.onEvent);
		managed.busy = true;
		try {
			return await this.summarize(managed, output, signal);
		} finally {
			output.close();
			this.releaseAgent(managed);
		}
	}

	private async summarize(
		managed: ManagedAgent,
		output: SdkRunOutput,
		signal: AbortSignal,
	): Promise<SummarizeChatResult> {
		const run = signal.aborted
			? undefined
			: await this.startedRun(managed.agent.summarize(), managed, signal);
		if (!run) {
			throw new Error(SUMMARIZE_CANCELLED);
		}

		let summary: SummaryProgress | undefined;
		let finished: RunResult | undefined;
		const stopListening = this.cancelOnAbort(run, signal);
		try {
			summary = (await this.settle(this.readSummary(run, output), managed, signal))?.value;
			finished = summary && (await this.settle(run.wait(), managed, signal))?.value;
		} catch (error) {
			this.cancelRun(run);
			throw error;
		} finally {
			stopListening();
		}

		if (!summary || !finished || finished.status === "cancelled") {
			throw new Error(SUMMARIZE_CANCELLED);
		}
		if (finished.status === "error") {
			if (summary.completedEvent) {
				await output.emit({ type: "summary", status: "error" });
			}
			throw new Error(finished.error?.message ?? finished.result ?? "Summarization failed");
		}
		if (summary.status === "error") {
			throw new Error("Summarization failed; the conversation is unchanged");
		}
		if (finished.result && !summary.fallback) {
			await output.emit({ type: "summary_text", text: finished.result });
		}
		if (summary.completedEvent) {
			await output.emit(summary.completedEvent);
		}
		return {
			...(finished.result ? { summary: finished.result } : {}),
			...(summary.fallback ? { fallback: true } : {}),
		};
	}

	private async readSummary(run: Run, output: SdkRunOutput): Promise<SummaryProgress> {
		const progress: SummaryProgress = { fallback: false };
		for await (const message of run.stream()) {
			if (message.type === "usage") {
				await output.reportTurnTokens(message.usage);
				continue;
			}
			if (message.type === "summary") {
				progress.status = message.status;
				progress.fallback ||= message.fallback === true;
				if (message.status === "completed") {
					[progress.completedEvent] = sdkMessageToCursorStreamEvent(message);
					continue;
				}
			}
			await output.handleMessage(message);
		}
		return progress;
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
			const { code } = sdkErrorDetails(error);
			if (code === "feature_unavailable") {
				this.costUnavailable = true;
				this.logger.warn?.("[cursor-acp] Usage cost is not available for this account");
				return undefined;
			}
			if (code === "agent_not_found") {
				return undefined;
			}
			throw error;
		}
	}

	startPrompt(options: RunPromptOptions): CursorPromptRun {
		const cancellation = new AbortController();
		const { signal } = cancellation;
		let steerableRun: Run | undefined;
		let resolveSteeringKnown!: () => void;
		/** Resolves when the run starts, or when the prompt ends or is cancelled before that. */
		const steeringKnown = new Promise<void>((resolve) => {
			resolveSteeringKnown = resolve;
		});
		signal.addEventListener("abort", resolveSteeringKnown, { once: true });
		const completed = this.executePrompt(options, signal, (run) => {
			steerableRun = run;
			resolveSteeringKnown();
		});

		return {
			completed,
			cancel: () => cancellation.abort(),
			steer: async (text) => {
				// Creating or resuming the SDK agent can take some seconds.
				await steeringKnown;
				if (signal.aborted || !steerableRun?.steer) {
					return "revert_to_followup";
				}
				const outcome = await steerableRun.steer(text);
				return outcome === "revert_to_followup" ? outcome : "complete_delivered";
			},
		};
	}

	/** `setSteerableRun` gets the run when it starts, and `undefined` when its stream has ended. */
	private async executePrompt(
		options: RunPromptOptions,
		signal: AbortSignal,
		setSteerableRun: (run: Run | undefined) => void,
	): Promise<RunPromptResult> {
		const output = new SdkRunOutput(options.onEvent, this.modelSelection(options).id);
		let managed: ManagedAgent | undefined;
		let run: Run | undefined;
		try {
			const resolved = await Promise.race([
				this.resolveAgent(options, signal),
				whenAborted(signal),
			]);
			if (!resolved) {
				return await this.finishCancelled(output);
			}
			managed = resolved.managed;
			this.useAgent(managed, output);
			await output.emit({
				type: "system",
				subtype: "init",
				session_id: managed.agent.agentId,
				...(resolved.missingAgentId ? { missing_session_id: resolved.missingAgentId } : {}),
			});
			if (signal.aborted) {
				return await this.finishCancelled(output);
			}

			run = await this.startedRun(
				this.startRun(options, managed, output, signal),
				managed,
				signal,
			);
			if (!run) {
				return await this.finishCancelled(output);
			}
			setSteerableRun(run);
			const stopListening = this.cancelOnAbort(run, signal);
			try {
				await this.settle(this.readRun(run, output), managed, signal);
			} finally {
				stopListening();
				setSteerableRun(undefined);
			}
			if (signal.aborted) {
				return await this.finishCancelled(output);
			}

			const finished = await this.settle(run.wait(), managed, signal);
			if (!finished || signal.aborted) {
				return await this.finishCancelled(output);
			}
			return await this.finishRun(options, managed, run, finished.value, output);
		} catch (error) {
			const { code, ...details } = sdkErrorDetails(error);
			if (managed && code === "resume_not_interrupted") {
				// The last saved turn has its final answer, so Cursor also has the prefix.
				this.agentsWithoutPrefix.delete(managed.agent.agentId);
				return await this.finish(output, {
					...sdkRunResultToCursorResultEvent({ status: "finished" }),
					already_answered: true,
				});
			}
			// The run goes on without a reader otherwise, for example when the client is gone.
			if (run) {
				this.cancelRun(run);
			}
			if (managed) {
				this.retireAgent(managed);
			}
			if (signal.aborted) {
				return await this.finishCancelled(output);
			}
			const resultEvent = sdkRunResultToCursorResultEvent({
				status: "error",
				errorText: errorMessage(error),
				errorCode: code,
				...details,
				// Without a run of this prompt, the last run of the agent is of an earlier turn.
				resumable: run !== undefined || options.resumeTurn,
			});
			this.logRunFailure(options, managed?.agent.agentId, run?.id, resultEvent, error);
			return await this.finish(output, resultEvent);
		} finally {
			output.close();
			setSteerableRun(undefined);
			if (managed) {
				this.releaseAgent(managed);
			}
		}
	}

	private async startRun(
		options: RunPromptOptions,
		{ agent }: ManagedAgent,
		output: SdkRunOutput,
		signal: AbortSignal,
	): Promise<Run> {
		this.logger.log?.(
			options.resumeTurn ? "[cursor-acp] SDK resume:" : "[cursor-acp] SDK prompt:",
			agent.agentId,
			options.workspace,
			options.modelId ?? "auto",
			options.modeId ?? "agent",
			this.agentConfig(options).autoReview ? "auto-review" : "run-everything",
		);

		if (options.resumeTurn) {
			const run = await this.resumeTurn(options, agent, output, signal);
			if (run) {
				this.agentsWithoutPrefix.delete(agent.agentId);
				return run;
			}
			await output.emit({ type: "system", subtype: "prompt_resent" });
		}

		const text =
			options.newChatPromptPrefix && this.agentsWithoutPrefix.has(agent.agentId)
				? `${options.newChatPromptPrefix}\n\n${options.prompt}`
				: options.prompt;
		// The SDK rejects the whole prompt when a local agent gets an image URL. The prompt
		// text already has the link.
		const images = options.images?.filter((image) => "data" in image);
		return await this.send(agent, images?.length ? { text, images } : text, {
			...this.runOptions(options, output),
			// The conversation keeps its mode, so leaving plan mode must be explicit.
			mode: options.modeId === "plan" ? "plan" : "agent",
		});
	}

	/** Returns `undefined` when the SDK has saved nothing of the interrupted turn. */
	private async resumeTurn(
		options: RunPromptOptions,
		agent: SDKAgent,
		output: SdkRunOutput,
		signal: AbortSignal,
	): Promise<Run | undefined> {
		try {
			return await this.withCurrentModelCatalog(
				async () => await agent.resumeTurn?.(this.runOptions(options, output)),
			);
		} catch (error) {
			const { code } = sdkErrorDetails(error);
			// The second code also comes from an agent that replaces a missing one.
			if (
				!signal.aborted &&
				(code === "resume_nothing_saved" || code === "resume_missing_last_run")
			) {
				return undefined;
			}
			throw error;
		}
	}

	private runOptions(
		options: RunPromptOptions,
		output: SdkRunOutput,
	): Pick<SendOptions, "model" | "onDelta" | "local"> {
		const { onToolApproval, onMcpElicitation } = options;
		const local = {
			...(onToolApproval
				? { onToolApproval: sdkApprovalHandler(onToolApproval, output) }
				: {}),
			...(onMcpElicitation
				? { onMcpElicitation: sdkElicitationHandler(onMcpElicitation, output) }
				: {}),
		};
		return {
			model: this.modelSelection(options),
			onDelta: async ({ update }) => await output.handleDelta(update),
			...(Object.keys(local).length > 0 ? { local } : {}),
		};
	}

	private async readRun(run: Run, output: SdkRunOutput): Promise<void> {
		for await (const message of run.stream()) {
			if (output.closed) {
				return;
			}
			await output.handleMessage(message);
		}
	}

	private async finishRun(
		options: RunPromptOptions,
		managed: ManagedAgent,
		run: Run,
		finished: RunResult,
		output: SdkRunOutput,
	): Promise<RunPromptResult> {
		const { agentId } = managed.agent;
		const requestId = finished.requestId ?? run.requestId;
		let transportFailure: string | undefined;
		if (finished.status === "finished") {
			this.agentsWithoutPrefix.delete(agentId);
			await output.closeOpenToolCalls("The tool call ended without a result");
			transportFailure = output.transportFailure;
		}
		const resultEvent = transportFailure
			? {
					...sdkRunResultToCursorResultEvent({
						status: "error",
						errorText: transportFailure,
						requestId,
					}),
					subtype: "transport_error",
				}
			: sdkRunResultToCursorResultEvent({
					status: finished.status,
					resultText: finished.result,
					errorText: finished.error?.message ?? finished.result,
					errorCode: finished.error?.code,
					requestId,
					resumable: true,
				});
		if (resultEvent.is_error === true) {
			this.logRunFailure(options, agentId, run.id, resultEvent);
			// An agent keeps the key it was opened with, so a later login does not reach it.
			if (transportFailure || failureFromResultEvent(resultEvent).kind === "auth") {
				this.retireAgent(managed);
			}
		}
		return await this.finish(output, resultEvent);
	}

	private async finishCancelled(output: SdkRunOutput): Promise<RunPromptResult> {
		return await this.finish(output, sdkRunResultToCursorResultEvent({ status: "cancelled" }));
	}

	/** Reports the result. The client may be gone, so a report that fails is only logged. */
	private async finish(
		output: SdkRunOutput,
		resultEvent: CursorStreamEvent,
	): Promise<RunPromptResult> {
		try {
			if (resultEvent.is_error === true) {
				await output.closeOpenToolCalls("The run ended before this tool call finished");
			}
			await output.emit(resultEvent);
		} catch (error) {
			this.logger.error("[cursor-acp] Unable to report the result of the run", error);
		}
		return output.result(resultEvent);
	}

	/** Waits for a run to start. A run that starts after the cancellation timeout is cancelled. */
	private async startedRun(
		starting: Promise<Run>,
		managed: ManagedAgent,
		signal: AbortSignal,
	): Promise<Run | undefined> {
		const started = await this.settle(starting, managed, signal);
		if (!started) {
			void starting.then(
				(run) => this.cancelRun(run),
				() => undefined,
			);
		}
		return started?.value;
	}

	/**
	 * Waits for a step of a run. After a cancellation, the step has a limited time to end;
	 * then the agent is unusable. Returns `undefined` when a cancelled step has no value.
	 */
	private async settle<T>(
		step: Promise<T>,
		managed: ManagedAgent,
		signal: AbortSignal,
	): Promise<{ value: T } | undefined> {
		const outcome = step.then((value) => ({ value }));
		const first = await Promise.race([outcome, whenAborted(signal)]);
		if (first) {
			return first;
		}

		let timer: NodeJS.Timeout | undefined;
		const timeout = new Promise<"timeout">((resolve) => {
			timer = setTimeout(resolve, this.cancellationDrainTimeoutMs, "timeout");
		});
		const drained = await Promise.race([outcome.catch(() => undefined), timeout]);
		clearTimeout(timer);
		if (drained === "timeout") {
			this.retireAgent(managed);
			return undefined;
		}
		return drained;
	}

	/** Returns a function that ends the link between the signal and the run. */
	private cancelOnAbort(run: Run, signal: AbortSignal): () => void {
		const cancel = () => this.cancelRun(run);
		if (signal.aborted) {
			cancel();
		} else {
			signal.addEventListener("abort", cancel, { once: true });
		}
		return () => signal.removeEventListener("abort", cancel);
	}

	private cancelRun(run: Run): void {
		void run.cancel().catch((error: unknown) => {
			this.logger.error("[cursor-acp] SDK cancellation failed", error);
		});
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
	 * Starts a run. The SDK closes a run whose process is gone, but it refuses a new run when
	 * the process ended before the run had started, or when a cancelled run did not end in
	 * time. Prompts of one session never overlap, so such a run is expired.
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
				if (sdkErrorDetails(error).code !== "agent_busy") {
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
	 * The SDK checks the model against a list that it keeps for about five minutes, so a
	 * model that Cursor has just added fails at first. When the current list has the model,
	 * the operation runs again with that list.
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
			this.retireAgent(managed);
		}
	}

	/** An agent that is in use now ends with its prompt; see `releaseAgent`. */
	credentialsChanged(): void {
		this.credentialsVersion += 1;
		this.costUnavailable = false;
		this.modelList = undefined;
		for (const managed of this.agents.values()) {
			if (!managed.busy) {
				this.retireAgent(managed);
			}
		}
	}

	async dispose(): Promise<void> {
		for (const managed of this.agents.values()) {
			this.retireAgent(managed);
		}
		try {
			await Agent.disposeLocalStores();
		} catch (error) {
			this.logger.warn?.("[cursor-acp] Failed to dispose SDK local stores", error);
		}
	}

	private useAgent(managed: ManagedAgent, output: SdkRunOutput): void {
		managed.busy = true;
		managed.onConnectionStateChange = (state) => {
			output.send({ type: "connection_state", ...state }).catch((error: unknown) => {
				this.logger.error("[cursor-acp] Unable to report the connection state", error);
			});
		};
	}

	private releaseAgent(managed: ManagedAgent): void {
		managed.busy = false;
		managed.onConnectionStateChange = undefined;
		if (managed.credentialsVersion !== this.credentialsVersion) {
			this.retireAgent(managed);
		}
	}

	private retireAgent(managed: ManagedAgent): void {
		if (this.agents.get(managed.agent.agentId) === managed) {
			this.agents.delete(managed.agent.agentId);
			this.closeAgent(managed.agent);
		}
	}

	private closeAgent(agent: SDKAgent): void {
		try {
			agent.close();
		} catch (error) {
			this.logger.error("[cursor-acp] Failed to close the SDK agent", error);
		}
	}

	private agentConfig(options: AgentSettings) {
		const autoReview = options.reviewPolicy !== "run-everything";
		const ask = options.modeId === "ask";
		const mcpServers = sdkMcpServers(options.mcpServers);
		return {
			autoReview,
			ask,
			mcpServers,
			key: JSON.stringify({
				autoReview,
				ask,
				roots: options.workspaceRoots ?? [],
				mcpServers: mcpServers ?? null,
			}),
		};
	}

	private modelSelection(options: AgentSettings) {
		return buildSdkModelSelection(
			options.modelId ?? "auto",
			options.modelCatalog,
			options.thinkingLevel,
			options.fastValue,
			options.contextValue,
		);
	}

	private agentOptions(
		options: AgentSettings,
		onConnectionStateChange: (state: SDKConnectionState) => void,
	): AgentOptions {
		const config = this.agentConfig(options);
		return {
			...(this.apiKey ? { apiKey: this.apiKey } : {}),
			model: this.modelSelection(options),
			local: {
				...buildLocalAgentOptions(
					options.workspace,
					config.autoReview,
					options.workspaceRoots,
				),
				onConnectionStateChange,
			},
			...(config.ask ? { tools: [] } : {}),
			...(config.mcpServers ? { mcpServers: config.mcpServers } : {}),
		};
	}

	/**
	 * Resumes the agent of the chat, or creates one. `missingAgentId` is set when the chat
	 * had an agent that was not found.
	 */
	private async resolveAgent(
		options: RunPromptOptions,
		signal: AbortSignal,
	): Promise<{ managed: ManagedAgent; missingAgentId?: string }> {
		const { backendSessionId } = options;
		let missingAgentId: string | undefined;
		if (isResumableAgentId(backendSessionId)) {
			try {
				return { managed: await this.resumeAgent(backendSessionId, options, signal) };
			} catch (error) {
				if (signal.aborted || sdkErrorDetails(error).code !== "agent_not_found") {
					throw error;
				}
				this.logger.warn?.(
					"[cursor-acp] Saved SDK agent not found; creating a new agent",
					backendSessionId,
				);
				missingAgentId = backendSessionId;
			}
		}

		const managed = await this.openAgent(options, signal, (agentOptions) =>
			Agent.create(agentOptions),
		);
		this.agentsWithoutPrefix.add(managed.agent.agentId);
		return { managed, missingAgentId };
	}

	/** Returns the open agent of the chat, unless its options or credentials have changed. */
	private async resumeAgent(
		agentId: string,
		options: AgentSettings,
		signal: AbortSignal,
	): Promise<ManagedAgent> {
		const cached = this.agents.get(agentId);
		if (cached) {
			if (
				cached.cwd === options.workspace &&
				cached.configKey === this.agentConfig(options).key &&
				cached.credentialsVersion === this.credentialsVersion
			) {
				return cached;
			}
			this.retireAgent(cached);
		}
		return await this.openAgent(options, signal, (agentOptions) =>
			Agent.resume(agentId, agentOptions),
		);
	}

	/**
	 * Opens an agent and keeps it for later prompts. After a cancellation, a newer prompt can
	 * already have its own agent for the same chat, so a late agent is only closed.
	 */
	private async openAgent(
		options: AgentSettings,
		signal: AbortSignal,
		open: (agentOptions: AgentOptions) => Promise<SDKAgent>,
	): Promise<ManagedAgent> {
		const { credentialsVersion } = this;
		let managed: ManagedAgent | undefined;
		const agentOptions = this.agentOptions(options, (state) =>
			managed?.onConnectionStateChange?.(state),
		);
		const agent = await this.withCurrentModelCatalog(async () => await open(agentOptions));
		if (signal.aborted) {
			this.closeAgent(agent);
			throw new Error("Cancelled while the Cursor agent was opened");
		}
		managed = {
			agent,
			cwd: options.workspace,
			configKey: this.agentConfig(options).key,
			credentialsVersion,
			busy: false,
		};
		this.agents.set(agent.agentId, managed);
		return managed;
	}
}
