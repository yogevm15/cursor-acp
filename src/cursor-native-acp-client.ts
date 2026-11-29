import {
	AuthenticateRequest,
	ClientCapabilities,
	ClientConnection,
	NewSessionRequest,
	PromptRequest,
	PromptResponse,
	ReadTextFileRequest,
	ReadTextFileResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
	SetSessionModeRequest,
	SetSessionModeResponse,
	WriteTextFileRequest,
	WriteTextFileResponse,
	client as createClientApp,
	methods,
	ndJsonStream,
} from "@agentclientprotocol/sdk/unstable";
import { ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import { getAcpMaxMessageBytes, withLenientClientRequests } from "./acp-wire-compat.js";
import { getDefaultCursorAgentCommand } from "./cursor-agent-command.js";
import type {
	ExtendedLoadSessionResponse,
	ExtendedNewSessionResponse,
	LegacySetSessionModelResponse,
} from "./legacy-session-models.js";
import { normalizeModelId } from "./model-id.js";
import { isObject, nodeToWebReadable, nodeToWebWritable, Logger, stripAnsi } from "./utils.js";

export type NativeModeId = "agent" | "ask" | "plan";

export interface NativeSessionCallbacks {
	onSessionUpdate: (notification: SessionNotification) => Promise<void> | void;
	onRequestPermission: (
		request: RequestPermissionRequest,
	) => Promise<RequestPermissionResponse> | RequestPermissionResponse;
	onReadTextFile?: (request: ReadTextFileRequest) => Promise<ReadTextFileResponse>;
	onWriteTextFile?: (request: WriteTextFileRequest) => Promise<WriteTextFileResponse>;
	/** Forward Cursor ACP extension requests (e.g. `cursor/ask_question`) to the outer client. */
	onExtMethod?: (
		method: string,
		params: Record<string, unknown>,
	) => Promise<Record<string, unknown>>;
	/** Forward Cursor ACP extension notifications (e.g. `cursor/update_todos`) to the outer client. */
	onExtNotification?: (method: string, params: Record<string, unknown>) => Promise<void>;
	onUnexpectedClose?: (error: Error) => void;
}

export interface CreateNativeSessionOptions {
	clientCapabilities?: ClientCapabilities;
	command?: string;
	cwd: string;
	logger?: Logger;
	mcpServers?: NewSessionRequest["mcpServers"];
	modelId?: string;
}

export interface NativeSessionBackend {
	readonly nativeSessionId: string | undefined;
	readonly alive: boolean;
	cancel(): Promise<void>;
	close(): Promise<void>;
	createSessionBackend(): Promise<ExtendedNewSessionResponse>;
	loadSessionBackend(nativeSessionId: string): Promise<ExtendedLoadSessionResponse>;
	prompt(promptText: string): Promise<PromptResponse>;
	restartBackend(): Promise<ExtendedNewSessionResponse>;
	setNativeMode(modeId: NativeModeId): Promise<SetSessionModeResponse | void>;
	setNativeModel(modelId: string): Promise<LegacySetSessionModelResponse | void>;
}

function buildNativeClientApp(callbacks: NativeSessionCallbacks, logger: Logger) {
	return createClientApp({ name: "cursor-acp-native-proxy" })
		.onRequest(methods.client.session.requestPermission, ({ params }) =>
			callbacks.onRequestPermission(params),
		)
		.onNotification(methods.client.session.update, async ({ params }) => {
			await callbacks.onSessionUpdate(params);
		})
		.onRequest(methods.client.fs.readTextFile, async ({ params }) => {
			if (!callbacks.onReadTextFile) {
				throw new Error("readTextFile is not available");
			}
			return await callbacks.onReadTextFile(params);
		})
		.onRequest(methods.client.fs.writeTextFile, async ({ params }) => {
			if (!callbacks.onWriteTextFile) {
				throw new Error("writeTextFile is not available");
			}
			return await callbacks.onWriteTextFile(params);
		})
		.onRequest("*", async ({ method, params }) => {
			const record = isObject(params) ? params : {};
			if (callbacks.onExtMethod) {
				return await callbacks.onExtMethod(method, record);
			}
			logger.warn?.("[cursor-acp] ignoring native ACP extension method", method, record);
			return {};
		})
		.onNotification("*", async ({ method, params }) => {
			const record = isObject(params) ? params : {};
			if (callbacks.onExtNotification) {
				await callbacks.onExtNotification(method, record);
				return;
			}
			logger.warn?.(
				"[cursor-acp] ignoring native ACP extension notification",
				method,
				record,
			);
		});
}

export class CursorNativeAcpClient implements NativeSessionBackend {
	private child: ChildProcessWithoutNullStreams | null = null;
	private closing = false;
	private connection: ClientConnection | null = null;
	private initPromise: Promise<void> | null = null;
	private currentPrompt: Promise<PromptResponse> | null = null;

	nativeSessionId: string | undefined;

	constructor(
		private readonly options: CreateNativeSessionOptions,
		private readonly callbacks: NativeSessionCallbacks,
	) {}

	get alive(): boolean {
		return this.child !== null && this.connection !== null && !this.connection.signal.aborted;
	}

	async createSessionBackend(): Promise<ExtendedNewSessionResponse> {
		await this.ensureStarted();
		const connection = this.requireConnection();

		const response = (await connection.agent.request(methods.agent.session.new, {
			cwd: this.options.cwd,
			mcpServers: this.options.mcpServers ?? [],
		})) as ExtendedNewSessionResponse;
		this.nativeSessionId = response.sessionId;
		return response;
	}

	async loadSessionBackend(nativeSessionId: string): Promise<ExtendedLoadSessionResponse> {
		await this.ensureStarted();
		const connection = this.requireConnection();

		const response = (await connection.agent.request(methods.agent.session.load, {
			sessionId: nativeSessionId,
			cwd: this.options.cwd,
			mcpServers: this.options.mcpServers ?? [],
		})) as ExtendedLoadSessionResponse;
		this.nativeSessionId = nativeSessionId;
		return response;
	}

	async restartBackend(): Promise<ExtendedNewSessionResponse> {
		await this.close();
		return await this.createSessionBackend();
	}

	async prompt(promptText: string): Promise<PromptResponse> {
		await this.ensureStarted();
		const connection = this.requireConnection();
		const sessionId = this.requireNativeSessionId();

		const request: PromptRequest = {
			sessionId,
			prompt: [{ type: "text", text: promptText }],
		};

		const promptPromise = connection.agent.request(methods.agent.session.prompt, request);
		this.currentPrompt = promptPromise;
		try {
			return await promptPromise;
		} finally {
			if (this.currentPrompt === promptPromise) {
				this.currentPrompt = null;
			}
		}
	}

	async setNativeMode(modeId: NativeModeId): Promise<SetSessionModeResponse | void> {
		await this.ensureStarted();
		const connection = this.requireConnection();

		const request: SetSessionModeRequest = {
			sessionId: this.requireNativeSessionId(),
			modeId,
		};
		return await connection.agent.request(methods.agent.session.setMode, request);
	}

	async setNativeModel(_modelId: string): Promise<LegacySetSessionModelResponse | void> {
		// ACP 1.4 removed the unstable session/set_model method. Production prompts
		// now select models through the Cursor SDK; this bridge remains load-only.
		return {};
	}

	async cancel(): Promise<void> {
		if (!this.alive || !this.nativeSessionId) {
			return;
		}

		await this.requireConnection().agent.notify(methods.agent.session.cancel, {
			sessionId: this.nativeSessionId,
		});
	}

	async close(): Promise<void> {
		const child = this.child;
		if (!child) {
			return;
		}

		this.closing = true;
		this.initPromise = null;
		this.nativeSessionId = undefined;

		await new Promise<void>((resolve) => {
			const onClose = () => {
				child.removeAllListeners();
				resolve();
			};

			child.once("close", onClose);
			child.stdin.end();
			child.kill("SIGTERM");
			setTimeout(() => {
				if (!child.killed) {
					child.kill("SIGKILL");
				}
			}, 1000).unref?.();
		});

		this.child = null;
		this.connection = null;
		this.closing = false;
	}

	private async ensureStarted(): Promise<void> {
		if (this.initPromise) {
			return await this.initPromise;
		}

		this.initPromise = this.start();

		try {
			await this.initPromise;
		} catch (error) {
			this.initPromise = null;
			this.child = null;
			this.connection = null;
			throw error;
		}
	}

	private async start(): Promise<void> {
		const args: string[] = [];
		if (this.options.modelId) {
			args.push("--model", normalizeModelId(this.options.modelId));
		}
		args.push("acp");

		this.options.logger?.log?.(
			"[cursor-acp] spawning native ACP:",
			this.options.command ?? getDefaultCursorAgentCommand(),
			args.join(" "),
		);

		const child = spawn(this.options.command ?? getDefaultCursorAgentCommand(), args, {
			cwd: this.options.cwd,
			env: process.env,
			stdio: ["pipe", "pipe", "pipe"],
		});
		this.child = child;

		child.stderr.on("data", (chunk: Buffer) => {
			const text = stripAnsi(chunk.toString("utf8")).trim();
			if (text.length > 0) {
				this.options.logger?.error?.("[cursor-acp] native ACP stderr:", text);
			}
		});

		const stream = withLenientClientRequests(
			ndJsonStream(nodeToWebWritable(child.stdin), nodeToWebReadable(child.stdout), {
				maxMessageBytes: getAcpMaxMessageBytes(),
			}),
		);
		const app = buildNativeClientApp(this.callbacks, this.options.logger ?? console);
		const connection = app.connect(stream);
		this.connection = connection;

		child.once("error", (error) => {
			if (!this.closing) {
				this.callbacks.onUnexpectedClose?.(error);
			}
		});
		child.once("close", (code, signal) => {
			this.child = null;
			this.connection = null;
			this.nativeSessionId = undefined;
			this.initPromise = null;

			if (this.closing) {
				return;
			}

			this.callbacks.onUnexpectedClose?.(
				new Error(
					`Native ACP process exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})`,
				),
			);
		});

		await connection.agent.request(methods.agent.initialize, {
			protocolVersion: 1,
			clientCapabilities: this.buildInnerClientCapabilities(this.options.clientCapabilities),
			clientInfo: {
				name: "cursor-acp",
				version: "native-proxy",
			},
		});

		const authRequest: AuthenticateRequest = { methodId: "cursor_login" };
		await connection.agent.request(methods.agent.authenticate, authRequest);
	}

	private requireConnection(): ClientConnection {
		if (!this.connection) {
			throw new Error("Native ACP connection is not initialized");
		}

		return this.connection;
	}

	private requireNativeSessionId(): string {
		if (!this.nativeSessionId) {
			throw new Error("Native ACP session is not initialized");
		}

		return this.nativeSessionId;
	}

	/** Mirror the outer client's fs/terminal flags so native `cursor-agent acp` can use them. */
	private buildInnerClientCapabilities(outer?: ClientCapabilities): ClientCapabilities {
		const fs = outer?.fs;
		return {
			_meta: outer?._meta,
			auth: outer?.auth,
			fs: {
				readTextFile: fs?.readTextFile ?? false,
				writeTextFile: fs?.writeTextFile ?? false,
			},
			terminal: outer?.terminal ?? false,
		};
	}
}
