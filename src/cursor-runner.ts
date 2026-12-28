import type { McpServer } from "@agentclientprotocol/sdk/unstable";
import type { SDKImage } from "@cursor/sdk";
import type { CursorModelDescriptor } from "./model-types.js";

type Environment = Record<string, string | undefined>;

export type CursorPromptImage = SDKImage;

/**
 * A running `tool_call` has the subtype `started`, then `updated` when its arguments have
 * changed, and at the end `completed`.
 */
export interface CursorStreamEvent {
	type: string;
	subtype?: string;
	[key: string]: unknown;
}

/** A tool call that the backend does not run without an approval. */
export interface ToolApprovalRequest {
	/** The `call_id` of the call in the events. The calls of subagents have no events. */
	callId?: string;
	/** The name and arguments, like in the payload of a `tool_call` event. */
	toolName: string;
	args: Record<string, unknown>;
	/** The change of a file, as a unified diff. */
	edit?: { path: string; diff: string };
	/** Why the call needs an approval. */
	reason?: string;
}

/** The model gets the `reason` of a rejection. */
export type ToolApprovalDecision = { approved: true } | { approved: false; reason: string };

export interface RunPromptOptions {
	workspace: string;
	/** All workspace roots, `workspace` first. Project rules and skills load from each. */
	workspaceRoots?: string[];
	prompt: string;
	/** Added before `prompt` until a new backend chat has answered for the first time. */
	newChatPromptPrefix?: string;
	images?: CursorPromptImage[];
	backendSessionId?: string;
	modelId?: string;
	modeId?: "plan" | "ask";
	reviewPolicy?: "auto-review" | "run-everything";
	streamPartialOutput?: boolean;
	env?: Environment;
	modelCatalog?: CursorModelDescriptor[];
	thinkingLevel?: string;
	fastValue?: string;
	contextValue?: string;
	mcpServers?: McpServer[];
	onEvent?: (event: CursorStreamEvent) => Promise<void> | void;
	/**
	 * Decides the tool calls that Auto-review does not approve; without it they are refused.
	 * With `run-everything`, the SDK would ask for every call. The CLI runner cannot ask.
	 * Several calls can wait at the same time. An abort of `signal` ends the wait.
	 */
	onToolApproval?: (
		request: ToolApprovalRequest,
		signal: AbortSignal,
	) => Promise<ToolApprovalDecision>;
}

export interface RunPromptResult {
	events: CursorStreamEvent[];
	resultEvent?: CursorStreamEvent;
	stderr: string;
	exitCode: number;
}

/** `revert_to_followup` means the running turn did not take the text; send it as a new turn. */
export type SteerOutcome = "complete_delivered" | "revert_to_followup";

export interface CursorPromptRun {
	completed: Promise<RunPromptResult>;
	cancel: () => void;
	/**
	 * Adds text to the running turn. A call before the backend run has started waits for
	 * it. Runners without steering omit this.
	 */
	steer?: (text: string) => Promise<SteerOutcome>;
}

export interface ForkChatOptions {
	backendSessionId: string;
	/** Workspace of the source session. */
	sourceWorkspace: string;
	/** Workspace of the new session. */
	workspace: string;
}

/** Billed cost of one backend chat, in cents. */
export interface ChatCost {
	/** Amount actually charged; 0 for usage included in the plan. */
	chargedCents: number;
	/** Undiscounted model token cost. */
	rawCostCents: number;
}

export interface SummarizeChatOptions {
	backendSessionId: string;
	workspace: string;
	workspaceRoots?: string[];
	modelId?: string;
	modelCatalog?: CursorModelDescriptor[];
	thinkingLevel?: string;
	fastValue?: string;
	contextValue?: string;
	mcpServers?: McpServer[];
	reviewPolicy?: "auto-review" | "run-everything";
	/** Cancels the summarization; the conversation then stays unchanged. */
	signal?: AbortSignal;
	onEvent?: (event: CursorStreamEvent) => Promise<void> | void;
}

export interface SummarizeChatResult {
	summary?: string;
	fallback?: boolean;
}

export interface CursorRunner {
	listModels(): Promise<CursorModelDescriptor[]>;
	createChat(): Promise<string>;
	startPrompt(options: RunPromptOptions): CursorPromptRun;
	/**
	 * Copies a backend chat and returns the ID of the copy. Returns `undefined` when the
	 * source has no backend chat to copy. Runners that cannot copy chats omit this.
	 */
	forkChat?(options: ForkChatOptions): Promise<string | undefined>;
	/**
	 * Returns the billed cost of a backend chat, or `undefined` when the backend does not
	 * report it. Runners without cost data omit this.
	 */
	getChatCost?(backendSessionId: string): Promise<ChatCost | undefined>;
	/** Summarizes a backend chat's conversation to free context. */
	summarizeChat?(options: SummarizeChatOptions): Promise<SummarizeChatResult>;
	/** Deletes a persisted backend chat from the local store. */
	deleteChat?(backendSessionId: string, workspace: string): Promise<void>;
	/** Frees what the runner keeps open for a backend chat. The chat stays resumable. */
	closeChat?(backendSessionId: string): Promise<void>;
	/**
	 * Called after a login or logout. Backend chats that the runner keeps open must not go
	 * on with the earlier credentials.
	 */
	credentialsChanged?(): void;
	/** Frees everything that the runner keeps open, before the process exits. */
	dispose?(): Promise<void>;
}
