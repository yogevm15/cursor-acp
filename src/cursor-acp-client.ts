import type {
	AuthStatusUpdateNotification,
	CompleteElicitationNotification,
	CreateElicitationRequest,
	CreateElicitationResponse,
	ReadTextFileRequest,
	ReadTextFileResponse,
	RequestPermissionRequest,
	RequestPermissionResponse,
	SessionNotification,
	WriteTextFileRequest,
	WriteTextFileResponse,
} from "@agentclientprotocol/sdk/unstable";

/** Client surface used by {@link CursorAcpAgent}. */
export type CursorAcpClient = {
	sessionUpdate(params: SessionNotification): Promise<void>;
	authStatusUpdate(params: AuthStatusUpdateNotification): Promise<void>;
	/** An abort of `signal` withdraws the request and rejects at once. */
	requestPermission(
		params: RequestPermissionRequest,
		signal?: AbortSignal,
	): Promise<RequestPermissionResponse>;
	/** An abort of `signal` withdraws the request and rejects at once. */
	createElicitation(
		params: CreateElicitationRequest,
		signal?: AbortSignal,
	): Promise<CreateElicitationResponse>;
	completeElicitation(params: CompleteElicitationNotification): Promise<void>;
	readTextFile(params: ReadTextFileRequest): Promise<ReadTextFileResponse>;
	writeTextFile(params: WriteTextFileRequest): Promise<WriteTextFileResponse>;
	extMethod(method: string, params: Record<string, unknown>): Promise<Record<string, unknown>>;
	extNotification(method: string, params: Record<string, unknown>): Promise<void>;
};
