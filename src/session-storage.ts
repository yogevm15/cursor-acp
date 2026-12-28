import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { SessionInfo, SessionNotification } from "@agentclientprotocol/sdk/unstable";
import { normalizeModeId, SessionModeId } from "./settings.js";
import { isObject, truncateText } from "./utils.js";

const NO_TITLE_PLACEHOLDER = "[no title]";
const MAX_TITLE_LENGTH = 128;

/** File systems allow 255 bytes per name; a longer encoded path is cut and gets a hash. */
const MAX_ENCODED_PATH_BYTES = 200;
const ENCODED_PATH_PREFIX_BYTES = 180;

export function getCursorAcpConfigDir(): string {
	return process.env.CURSOR_ACP_CONFIG_DIR ?? path.join(os.homedir(), ".cursor-acp");
}

export interface SessionHistoryEntry {
	type: "user" | "assistant";
	timestamp: string;
	sessionId: string;
	cwd?: string;
	/** The ACP `messageId` of the last step of an assistant reply; replay sends this ID. */
	messageId?: string;
	/** The ACP `messageId` of each step of an assistant reply. A client forks at any of them. */
	messageIds?: string[];
	message: {
		role: "user" | "assistant";
		content: string | unknown[];
	};
}

export interface SessionMeta {
	backendSessionId?: string;
	modeId?: SessionModeId;
	modelId?: string;
	thinkingLevel?: string;
	fastValue?: string;
	contextValue?: string;
	title?: string;
}

export interface SessionMetaEntry extends SessionMeta {
	type: "session_meta";
	timestamp: string;
	sessionId: string;
	cwd: string;
}

/** One line of a session file. Other versions and tools can write any fields. */
type StoredEntry = Record<string, unknown>;

function sessionsRoot(): string {
	return path.join(getCursorAcpConfigDir(), "sessions");
}

function withoutTrailingSeparators(projectPath: string): string {
	return projectPath.replace(/[\\/]+$/, "");
}

/**
 * Encodes a project path as one directory name: separators and colons become hyphens, and
 * the leading slash is removed. The result for `/` is empty, so its sessions are in the
 * sessions root.
 */
export function encodeProjectPath(projectPath: string): string {
	const normalized = withoutTrailingSeparators(projectPath);
	const encoded = normalized.replace(/^\//, "").replace(/[\\/:]/g, "-");
	const bytes = Buffer.from(encoded);
	if (bytes.length <= MAX_ENCODED_PATH_BYTES) {
		return encoded;
	}
	// A streaming decode leaves out a character that the cut splits.
	const prefix = new TextDecoder().decode(bytes.subarray(0, ENCODED_PATH_PREFIX_BYTES), {
		stream: true,
	});
	const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 16);
	return `${prefix}-${hash}`;
}

/**
 * The directory names that hold the sessions of a project, the current one first. Earlier
 * versions kept backslashes (nested directories on Windows), trailing separators, and long
 * names.
 */
function projectDirNames(cwd: string): string[] {
	const legacyName = withoutTrailingSeparators(cwd).replace(/^\//, "").replace(/[/:]/g, "-");
	return [...new Set([encodeProjectPath(cwd), legacyName, `${legacyName}-`])];
}

/** Whether a session ID can be used as a file name. */
export function isSafeSessionId(sessionId: string): boolean {
	return sessionId !== "" && sessionId !== "." && !/[/\\\0]|\.\./.test(sessionId);
}

/**
 * Build the full path to a session file.
 */
export function sessionFilePath(cwd: string, sessionId: string): string {
	if (!isSafeSessionId(sessionId)) {
		throw new Error(`Invalid session ID: ${sessionId}`);
	}
	return path.join(sessionsRoot(), encodeProjectPath(cwd), `${sessionId}.jsonl`);
}

/**
 * Ensure the session directory exists and return its path.
 */
export async function ensureSessionDir(cwd: string): Promise<string> {
	const dir = path.join(sessionsRoot(), encodeProjectPath(cwd));
	await fs.promises.mkdir(dir, { recursive: true });
	return dir;
}

/** The last queued change of each session, by file name. */
const pendingChanges = new Map<string, Promise<void>>();

/**
 * Runs the changes of one session one after the other. Node writes a large line in several
 * chunks, so a parallel write could end up in the middle of it. The key is the file name
 * without the directory, so a move is also in order with writes to its old and new path.
 */
function enqueueChange(filePath: string, change: () => Promise<void>): Promise<void> {
	const key = path.basename(filePath);
	const result = (pendingChanges.get(key) ?? Promise.resolve()).then(change);
	const settled = result
		.catch(() => {})
		.then(() => {
			if (pendingChanges.get(key) === settled) {
				pendingChanges.delete(key);
			}
		});
	pendingChanges.set(key, settled);
	return result;
}

async function appendEntry(
	filePath: string,
	entry: SessionHistoryEntry | SessionMetaEntry,
): Promise<void> {
	const line = JSON.stringify(entry) + "\n";
	await enqueueChange(filePath, async () => {
		await fs.promises.mkdir(path.dirname(filePath), { recursive: true });
		await fs.promises.appendFile(filePath, line, "utf-8");
	});
}

/**
 * Append a history entry to the session file.
 */
export async function appendSessionEntry(
	cwd: string,
	sessionId: string,
	entry: SessionHistoryEntry,
): Promise<void> {
	await appendEntry(sessionFilePath(cwd, sessionId), entry);
}

/**
 * Record session metadata (e.g. backendSessionId) to the session file.
 */
export async function recordSessionMeta(
	cwd: string,
	sessionId: string,
	meta: SessionMeta,
): Promise<void> {
	await appendEntry(sessionFilePath(cwd, sessionId), {
		type: "session_meta",
		timestamp: new Date().toISOString(),
		sessionId,
		cwd,
		...meta,
	});
}

/**
 * Record an explicit session title in an existing session file.
 */
export async function recordSessionTitle(
	filePath: string,
	cwd: string,
	sessionId: string,
	title: string,
): Promise<void> {
	await appendEntry(filePath, {
		type: "session_meta",
		timestamp: new Date().toISOString(),
		sessionId,
		cwd,
		title,
	});
}

/**
 * Delete a persisted session file if it exists.
 */
export async function deleteSessionFile(filePath: string): Promise<void> {
	await enqueueChange(filePath, () => fs.promises.rm(filePath, { force: true }));
}

/**
 * Moves a session file to the project directory of `cwd`, where later entries are written,
 * and returns its new path. Does nothing when the file is already there.
 */
export async function moveSessionFile(
	filePath: string,
	cwd: string,
	sessionId: string,
): Promise<string> {
	const target = sessionFilePath(cwd, sessionId);
	if (path.resolve(filePath) !== path.resolve(target)) {
		await enqueueChange(target, async () => {
			await ensureSessionDir(cwd);
			await fs.promises.rename(filePath, target);
		});
	}
	return target;
}

/** Parses the lines of a session file; bad lines are skipped. */
async function readEntries(filePath: string): Promise<StoredEntry[]> {
	const content = await fs.promises.readFile(filePath, "utf-8");
	return content.split("\n").flatMap((line) => {
		try {
			const entry: unknown = JSON.parse(line);
			return isObject(entry) ? [entry] : [];
		} catch {
			return [];
		}
	});
}

function isText(value: unknown): value is string {
	return typeof value === "string" && value.trim() !== "";
}

/** The last value of a field that has text. */
function latestText(entries: StoredEntry[], key: string): string | undefined {
	return entries.map((entry) => entry[key]).findLast(isText);
}

/**
 * Read session metadata from the session file, returning the latest stored values.
 */
export async function readSessionMeta(filePath: string): Promise<
	SessionMeta & {
		cwd?: string;
		/** Every backend session ID the session used, oldest first. */
		backendSessionIds?: string[];
	}
> {
	const entries = (await readEntries(filePath).catch(() => [])).filter(
		(entry) => entry.type === "session_meta",
	);
	const latest = (key: keyof SessionMeta) => latestText(entries, key)?.trim();
	const backendSessionIds = entries.map((entry) => entry.backendSessionId).filter(isText);
	const modeIds = entries.map((entry) => entry.modeId).filter(isText);
	return {
		cwd: latestText(entries, "cwd"),
		backendSessionId: latest("backendSessionId"),
		backendSessionIds:
			backendSessionIds.length > 0 ? [...new Set(backendSessionIds)] : undefined,
		modeId: modeIds.map(normalizeModeId).findLast((modeId) => modeId !== null) ?? undefined,
		modelId: latest("modelId"),
		thinkingLevel: latest("thinkingLevel"),
		fastValue: latest("fastValue"),
		contextValue: latest("contextValue"),
		title: latest("title"),
	};
}

/**
 * Record a user message to the session history.
 */
export async function recordUserMessage(
	cwd: string,
	sessionId: string,
	content: string,
): Promise<void> {
	const entry: SessionHistoryEntry = {
		type: "user",
		timestamp: new Date().toISOString(),
		sessionId,
		cwd,
		message: {
			role: "user",
			content,
		},
	};
	await appendSessionEntry(cwd, sessionId, entry);
}

/**
 * Record an assistant message to the session history. `messageIds` are the ACP message IDs
 * that streamed the message, oldest first.
 */
export async function recordAssistantMessage(
	cwd: string,
	sessionId: string,
	content: string | unknown[],
	messageIds?: string | readonly string[],
): Promise<void> {
	const ids = typeof messageIds === "string" ? [messageIds] : [...(messageIds ?? [])];
	const entry: SessionHistoryEntry = {
		type: "assistant",
		timestamp: new Date().toISOString(),
		sessionId,
		cwd,
		...(ids.length > 0 ? { messageId: ids[ids.length - 1] } : {}),
		...(ids.length > 1 ? { messageIds: ids } : {}),
		message: {
			role: "assistant",
			content,
		},
	};
	await appendSessionEntry(cwd, sessionId, entry);
}

async function exists(filePath: string): Promise<boolean> {
	try {
		await fs.promises.access(filePath);
		return true;
	} catch {
		return false;
	}
}

/** The names in a directory; empty when it is not a readable directory. */
async function listNames(dir: string): Promise<string[]> {
	try {
		return await fs.promises.readdir(dir);
	} catch {
		return [];
	}
}

/**
 * Yields the session files of one project, or of all of them. The sessions root is also a
 * project directory: the one of `/`.
 */
async function* sessionFiles(cwd?: string): AsyncGenerator<string> {
	const root = sessionsRoot();
	const projects = cwd ? projectDirNames(cwd) : ["", ...(await listNames(root))];
	for (const project of projects) {
		const dir = path.join(root, project);
		for (const name of await listNames(dir)) {
			if (name.endsWith(".jsonl")) {
				yield path.join(dir, name);
			}
		}
	}
}

/**
 * Find a session file by ID, first checking the given cwd's project directory,
 * then falling back to scanning all project directories.
 */
export async function findSessionFile(sessionId: string, cwd: string): Promise<string | null> {
	if (!isSafeSessionId(sessionId)) {
		return null;
	}

	for (const project of projectDirNames(cwd)) {
		const candidate = path.join(sessionsRoot(), project, `${sessionId}.jsonl`);
		if (await exists(candidate)) {
			return candidate;
		}
	}

	for await (const filePath of sessionFiles()) {
		if (path.basename(filePath) === `${sessionId}.jsonl`) {
			return filePath;
		}
	}
	return null;
}

/**
 * Sanitize a title by truncating and cleaning up whitespace.
 */
export function sanitizeSessionTitle(text: string): string {
	const sanitized = text.replace(/\s+/g, " ").trim();
	return sanitized.length <= MAX_TITLE_LENGTH
		? sanitized
		: truncateText(sanitized, MAX_TITLE_LENGTH - 3) + "...";
}

/** The text of each content item of a message, or `undefined` when there is no content. */
function messageTexts(entry: StoredEntry): string[] | undefined {
	const content = isObject(entry.message) ? entry.message.content : undefined;
	if (typeof content === "string") {
		return [content];
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	return content.map((item: unknown) => {
		const text = isObject(item) ? item.text : item;
		return typeof text === "string" ? text : "";
	});
}

/** The first message whose first content item has text makes the title. */
function titleFromMessages(messages: StoredEntry[]): string | undefined {
	for (const message of messages) {
		const title = sanitizeSessionTitle(messageTexts(message)?.[0] ?? "");
		if (title) {
			return title;
		}
	}
	return undefined;
}

/** Returns `undefined` for a file without messages, such as one with only metadata. */
async function readSessionInfo(
	filePath: string,
): Promise<(SessionInfo & { updatedAt: string }) | undefined> {
	const sessionId = path.basename(filePath, ".jsonl");
	const entries = (await readEntries(filePath)).filter(
		(entry) =>
			entry.isSidechain !== true &&
			(typeof entry.sessionId !== "string" || entry.sessionId === sessionId),
	);
	const userMessages = entries.filter((entry) => entry.type === "user");
	const messages = entries.filter((entry) => entry.type === "user" || entry.type === "assistant");
	const cwd = latestText(entries, "cwd");
	if (!cwd || messages.length === 0) {
		return undefined;
	}

	const customTitle = latestText(
		entries.filter((entry) => entry.type === "session_meta"),
		"title",
	);
	const { mtime } = await fs.promises.stat(filePath);
	return {
		sessionId,
		cwd,
		title:
			sanitizeSessionTitle(customTitle ?? "") ||
			titleFromMessages(userMessages) ||
			titleFromMessages(messages) ||
			NO_TITLE_PLACEHOLDER,
		updatedAt: mtime.toISOString(),
	};
}

/**
 * List all sessions, optionally filtered by cwd, the most recent first.
 */
export async function listSessions(cwd?: string): Promise<SessionInfo[]> {
	const sessions = new Map<string, SessionInfo & { updatedAt: string }>();
	for await (const filePath of sessionFiles(cwd)) {
		if (path.basename(filePath).startsWith("agent-")) {
			continue;
		}
		const session = await readSessionInfo(filePath).catch(() => undefined);
		// Different paths can have the same encoded name.
		if (
			!session ||
			(cwd && withoutTrailingSeparators(session.cwd) !== withoutTrailingSeparators(cwd))
		) {
			continue;
		}
		// Earlier versions could split one session into two files.
		const other = sessions.get(session.sessionId);
		if (!other || Date.parse(session.updatedAt) > Date.parse(other.updatedAt)) {
			sessions.set(session.sessionId, session);
		}
	}
	return [...sessions.values()].sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
}

export interface ReplayOptions {
	sessionId: string;
	filePath: string;
	sendNotification: (notification: SessionNotification) => Promise<void>;
}

interface StoredHistoryMessage {
	entry: StoredEntry;
	role: "user" | "assistant";
	text: string;
	/** Set for assistant messages: the ID that replay sends. */
	messageId?: string;
	/** Set for assistant messages: every ID that a client can fork at, `messageId` included. */
	messageIds?: string[];
}

/**
 * Converts one stored entry; returns `undefined` for metadata and other sessions.
 * `index` is the position of the message in the history. It gives an assistant message
 * that was stored without an ID the same ID at each replay.
 */
function toHistoryMessage(
	entry: StoredEntry,
	sessionId: string,
	index: number,
): StoredHistoryMessage | undefined {
	if (entry.type !== "user" && entry.type !== "assistant") {
		return undefined;
	}
	if (entry.sessionId && entry.sessionId !== sessionId) {
		return undefined;
	}
	const role = isObject(entry.message) ? entry.message.role : undefined;
	const text = messageTexts(entry)?.join("");
	if (text === undefined) {
		return undefined;
	}

	if (role === "user") {
		return { entry, role, text };
	}
	if (role !== "assistant") {
		return undefined;
	}
	const messageId = isText(entry.messageId) ? entry.messageId : `history-${index}`;
	const stepIds = Array.isArray(entry.messageIds) ? entry.messageIds.filter(isText) : [];
	const messageIds = stepIds.includes(messageId) ? stepIds : [...stepIds, messageId];
	return { entry, role, text, messageId, messageIds };
}

async function readHistoryMessages(
	filePath: string,
	sessionId: string,
): Promise<StoredHistoryMessage[]> {
	const messages: StoredHistoryMessage[] = [];
	for (const entry of await readEntries(filePath)) {
		const message = toHistoryMessage(entry, sessionId, messages.length);
		if (message) {
			messages.push(message);
		}
	}
	return messages;
}

/**
 * Replay session history by reading the JSONL file and emitting ACP notifications.
 */
export async function replaySessionHistory(options: ReplayOptions): Promise<void> {
	const { sessionId, filePath, sendNotification } = options;
	for (const { role, text, messageId } of await readHistoryMessages(filePath, sessionId)) {
		await sendNotification({
			sessionId,
			update: {
				sessionUpdate: role === "user" ? "user_message_chunk" : "agent_message_chunk",
				content: { type: "text", text },
				...(messageId ? { messageId } : {}),
			},
		});
	}
}

/**
 * Finds the assistant message where a fork ends; `messageId` can be the ID of any step of
 * that message. Returns the number of history messages up to and including it, and whether
 * it is the last message, or `undefined` when the history has no assistant message with
 * this ID.
 */
export async function findHistoryForkPoint(
	filePath: string,
	sessionId: string,
	messageId: string,
): Promise<{ messageCount: number; latest: boolean } | undefined> {
	const messages = await readHistoryMessages(filePath, sessionId);
	for (let index = messages.length - 1; index >= 0; index--) {
		if (messages[index]!.messageIds?.includes(messageId)) {
			return { messageCount: index + 1, latest: index === messages.length - 1 };
		}
	}
	return undefined;
}

/**
 * Copies the visible history of one session into a new session file, or only its first
 * `messageCount` messages. Session metadata is not copied; the caller records it for the
 * new session.
 */
export async function copySessionHistory(options: {
	sourceFilePath: string;
	sourceSessionId: string;
	cwd: string;
	sessionId: string;
	messageCount?: number;
}): Promise<void> {
	const messages = await readHistoryMessages(options.sourceFilePath, options.sourceSessionId);
	await ensureSessionDir(options.cwd);
	const lines = messages.slice(0, options.messageCount).map(
		({ entry, messageId, messageIds }) =>
			JSON.stringify({
				...entry,
				sessionId: options.sessionId,
				cwd: options.cwd,
				...(messageId ? { messageId } : {}),
				...(messageIds && messageIds.length > 1 ? { messageIds } : {}),
			}) + "\n",
	);
	await fs.promises.writeFile(sessionFilePath(options.cwd, options.sessionId), lines.join(""), {
		encoding: "utf-8",
		flag: "wx",
	});
}

/** Keeps the text prompt that carries earlier history within a usable size. */
const HISTORY_PROMPT_MAX_CHARS = 100_000;

/** The last `maxLength` UTF-16 units of `text`, without half of a surrogate pair at the start. */
function textEnd(text: string, maxLength: number): string {
	const end = text.slice(-maxLength);
	const firstUnit = end.charCodeAt(0);
	return firstUnit >= 0xdc00 && firstUnit <= 0xdfff ? end.slice(1) : end;
}

/**
 * Builds a prompt prefix that gives a new Cursor agent the visible history of a session.
 * The oldest messages are dropped first when the history is too long. The newest message is
 * always included, but only its end when it is too long itself.
 * Returns `undefined` when the session has no stored messages.
 */
export async function buildHistoryPromptPrefix(
	filePath: string,
	sessionId: string,
): Promise<string | undefined> {
	const messages = await readHistoryMessages(filePath, sessionId);
	if (messages.length === 0) {
		return undefined;
	}

	const blocks: string[] = [];
	const notes: string[] = [];
	let available = HISTORY_PROMPT_MAX_CHARS;
	for (const { role, text } of messages.reverse()) {
		const label = role === "user" ? "User:\n" : "Assistant:\n";
		if (label.length + text.length > available) {
			if (blocks.length === 0) {
				blocks.push(label + textEnd(text, available - label.length));
				notes.push(
					"Only the end of the newest message is included because the history is long.",
				);
			} else {
				notes.push("Older messages are not included because the history is long.");
			}
			break;
		}
		blocks.unshift(label + text);
		available -= label.length + text.length;
	}

	return [
		"This conversation continues an earlier conversation. Use the earlier messages below as context.",
		...notes,
		"<earlier_conversation>",
		blocks.join("\n\n"),
		"</earlier_conversation>",
		"",
		"New message:",
		"",
	].join("\n");
}
