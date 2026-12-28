import { describe, it, expect, beforeEach, afterEach } from "vitest";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import {
	buildHistoryPromptPrefix,
	copySessionHistory,
	deleteSessionFile,
	encodeProjectPath,
	findHistoryForkPoint,
	sanitizeSessionTitle,
	sessionFilePath,
	ensureSessionDir,
	appendSessionEntry,
	recordUserMessage,
	recordAssistantMessage,
	recordSessionMeta,
	recordSessionTitle,
	readSessionMeta,
	findSessionFile,
	isSafeSessionId,
	listSessions,
	moveSessionFile,
	replaySessionHistory,
	SessionHistoryEntry,
} from "../session-storage.js";
import { SessionNotification } from "@agentclientprotocol/sdk/unstable";

describe("session-storage", () => {
	let tempDir: string;
	let originalConfigDir: string | undefined;

	beforeEach(() => {
		tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "cursor-acp-test-"));
		originalConfigDir = process.env.CURSOR_ACP_CONFIG_DIR;
		process.env.CURSOR_ACP_CONFIG_DIR = tempDir;
	});

	afterEach(() => {
		if (originalConfigDir !== undefined) {
			process.env.CURSOR_ACP_CONFIG_DIR = originalConfigDir;
		} else {
			delete process.env.CURSOR_ACP_CONFIG_DIR;
		}
		fs.rmSync(tempDir, { recursive: true, force: true });
	});

	describe("encodeProjectPath", () => {
		it("removes leading slash and replaces separators", () => {
			expect(encodeProjectPath("/Users/test/project")).toBe("Users-test-project");
		});

		it("handles Windows-style colons", () => {
			expect(encodeProjectPath("C:/Users/test")).toBe("C--Users-test");
		});

		it("handles paths without leading slash", () => {
			expect(encodeProjectPath("relative/path")).toBe("relative-path");
		});
	});

	describe("encodeProjectPath edge cases", () => {
		it("encodes a Windows path as one directory name", () => {
			const encoded = encodeProjectPath("C:\\Users\\me\\proj");
			expect(encoded).toBe("C--Users-me-proj");
			expect(path.win32.basename(encoded)).toBe(encoded);
		});

		it("ignores trailing separators", () => {
			expect(encodeProjectPath("/repo/")).toBe("repo");
			expect(encodeProjectPath("C:\\repo\\")).toBe("C--repo");
			expect(encodeProjectPath("/")).toBe("");
		});

		it.each([
			["ASCII", `/${"a".repeat(30)}`.repeat(10)],
			["CJK", `/${"\u6f22\u5b57".repeat(10)}`.repeat(10)],
		])("shortens a long %s path and keeps it unique", async (_name, cwd) => {
			const encoded = encodeProjectPath(cwd);
			expect(Buffer.byteLength(encoded)).toBeLessThanOrEqual(200);
			expect(encoded).not.toContain("\ufffd");
			expect(encodeProjectPath(`${cwd}/`)).toBe(encoded);
			expect(encodeProjectPath(`${cwd}x`)).not.toBe(encoded);

			await recordUserMessage(cwd, "long", "Hello");
			expect((await listSessions(cwd)).map((session) => session.cwd)).toEqual([cwd]);
		});
	});

	describe("sessionFilePath", () => {
		it("builds correct path", () => {
			const result = sessionFilePath("/Users/test/project", "session-123");
			expect(result).toContain("sessions");
			expect(result).toContain("Users-test-project");
			expect(result).toContain("session-123.jsonl");
		});
	});

	describe("ensureSessionDir", () => {
		it("creates directory if it does not exist", async () => {
			const dir = await ensureSessionDir("/Users/test/project");
			expect(fs.existsSync(dir)).toBe(true);
			expect(dir).toContain("Users-test-project");
		});
	});

	describe("appendSessionEntry", () => {
		it("appends entry to session file", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";
			const entry: SessionHistoryEntry = {
				type: "user",
				timestamp: "2024-01-01T00:00:00.000Z",
				sessionId,
				cwd,
				message: { role: "user", content: "Hello" },
			};

			await appendSessionEntry(cwd, sessionId, entry);

			const filePath = sessionFilePath(cwd, sessionId);
			const content = fs.readFileSync(filePath, "utf-8");
			const parsed = JSON.parse(content.trim());
			expect(parsed.type).toBe("user");
			expect(parsed.message.content).toBe("Hello");
		});

		it("appends multiple entries", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await appendSessionEntry(cwd, sessionId, {
				type: "user",
				timestamp: "2024-01-01T00:00:00.000Z",
				sessionId,
				message: { role: "user", content: "First" },
			});

			await appendSessionEntry(cwd, sessionId, {
				type: "assistant",
				timestamp: "2024-01-01T00:00:01.000Z",
				sessionId,
				message: { role: "assistant", content: "Second" },
			});

			const filePath = sessionFilePath(cwd, sessionId);
			const lines = fs.readFileSync(filePath, "utf-8").trim().split("\n");
			expect(lines).toHaveLength(2);
		});
	});

	describe("recordUserMessage", () => {
		it("records user message with correct structure", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await recordUserMessage(cwd, sessionId, "Hello world");

			const filePath = sessionFilePath(cwd, sessionId);
			const content = fs.readFileSync(filePath, "utf-8");
			const entry = JSON.parse(content.trim());

			expect(entry.type).toBe("user");
			expect(entry.sessionId).toBe(sessionId);
			expect(entry.message.role).toBe("user");
			expect(entry.message.content).toBe("Hello world");
			expect(entry.timestamp).toBeDefined();
		});
	});

	describe("recordAssistantMessage", () => {
		it("records assistant message with correct structure", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await recordAssistantMessage(cwd, sessionId, "I can help with that");

			const filePath = sessionFilePath(cwd, sessionId);
			const content = fs.readFileSync(filePath, "utf-8");
			const entry = JSON.parse(content.trim());

			expect(entry.type).toBe("assistant");
			expect(entry.sessionId).toBe(sessionId);
			expect(entry.message.role).toBe("assistant");
			expect(entry.message.content).toBe("I can help with that");
		});
	});

	describe("session metadata", () => {
		it("records and reads the latest backend session id and mode", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await recordSessionMeta(cwd, sessionId, {
				backendSessionId: "backend-1",
				modeId: "default",
				modelId: "gpt-5.4-medium",
			});
			await recordSessionMeta(cwd, sessionId, {
				backendSessionId: "backend-2",
				modeId: "yolo",
				modelId: "gpt-5.2",
			});

			const meta = await readSessionMeta(sessionFilePath(cwd, sessionId));
			expect(meta).toEqual({
				cwd,
				backendSessionId: "backend-2",
				backendSessionIds: ["backend-1", "backend-2"],
				modeId: "yolo",
				modelId: "gpt-5.2",
			});
		});
	});

	describe("copySessionHistory", () => {
		it("copies only the visible messages and rewrites the session id and cwd", async () => {
			const sourceCwd = "/Users/test/source";
			const cwd = "/Users/test/fork";
			await recordSessionMeta(sourceCwd, "source", { backendSessionId: "agent-1" });
			await recordUserMessage(sourceCwd, "source", "Hello");
			await recordAssistantMessage(sourceCwd, "source", [{ type: "text", text: "Hi" }]);

			await copySessionHistory({
				sourceFilePath: sessionFilePath(sourceCwd, "source"),
				sourceSessionId: "source",
				cwd,
				sessionId: "fork",
			});

			const entries = fs
				.readFileSync(sessionFilePath(cwd, "fork"), "utf-8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(entries).toMatchObject([
				{ type: "user", sessionId: "fork", cwd, message: { content: "Hello" } },
				{ type: "assistant", sessionId: "fork", cwd },
			]);
			expect(await readSessionMeta(sessionFilePath(cwd, "fork"))).toEqual({});
		});

		it("copies the messages up to a fork point and keeps their message ids", async () => {
			const sourceCwd = "/Users/test/source";
			const cwd = "/Users/test/fork";
			const sourceFilePath = sessionFilePath(sourceCwd, "source");
			await recordUserMessage(sourceCwd, "source", "One");
			await recordAssistantMessage(sourceCwd, "source", "1");
			await recordUserMessage(sourceCwd, "source", "Two");
			await recordAssistantMessage(sourceCwd, "source", "2", "reply-2");
			await recordUserMessage(sourceCwd, "source", "Three");
			await recordAssistantMessage(sourceCwd, "source", "3", "reply-3");

			expect(await findHistoryForkPoint(sourceFilePath, "source", "reply-2")).toEqual({
				messageCount: 4,
				latest: false,
			});
			expect(await findHistoryForkPoint(sourceFilePath, "source", "reply-3")).toEqual({
				messageCount: 6,
				latest: true,
			});
			expect(await findHistoryForkPoint(sourceFilePath, "source", "history-1")).toEqual({
				messageCount: 2,
				latest: false,
			});
			expect(await findHistoryForkPoint(sourceFilePath, "source", "missing")).toBeUndefined();

			await copySessionHistory({
				sourceFilePath,
				sourceSessionId: "source",
				cwd,
				sessionId: "fork",
				messageCount: 4,
			});

			const entries = fs
				.readFileSync(sessionFilePath(cwd, "fork"), "utf-8")
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(entries.map((entry) => [entry.message.content, entry.messageId])).toEqual([
				["One", undefined],
				["1", "history-1"],
				["Two", undefined],
				["2", "reply-2"],
			]);
		});

		it("forks at any step of a reply and keeps the step ids in a copy", async () => {
			const sourceCwd = "/Users/test/source";
			const cwd = "/Users/test/fork";
			const sourceFilePath = sessionFilePath(sourceCwd, "source");
			await recordUserMessage(sourceCwd, "source", "One");
			await recordAssistantMessage(sourceCwd, "source", "1", ["step-a", "step-b"]);
			await recordUserMessage(sourceCwd, "source", "Two");
			await recordAssistantMessage(sourceCwd, "source", "2", ["step-c"]);

			for (const id of ["step-a", "step-b"]) {
				expect(await findHistoryForkPoint(sourceFilePath, "source", id)).toEqual({
					messageCount: 2,
					latest: false,
				});
			}
			expect(await findHistoryForkPoint(sourceFilePath, "source", "step-c")).toEqual({
				messageCount: 4,
				latest: true,
			});

			await copySessionHistory({
				sourceFilePath,
				sourceSessionId: "source",
				cwd,
				sessionId: "fork",
			});
			expect(
				await findHistoryForkPoint(sessionFilePath(cwd, "fork"), "fork", "step-a"),
			).toEqual({ messageCount: 2, latest: false });
		});
	});

	describe("buildHistoryPromptPrefix", () => {
		it("wraps the visible messages before the new message", async () => {
			const cwd = "/Users/test/project";
			await recordUserMessage(cwd, "s", "What is 2+2?");
			await recordAssistantMessage(cwd, "s", "4");

			const prefix = await buildHistoryPromptPrefix(sessionFilePath(cwd, "s"), "s");

			expect(prefix).toContain(
				"<earlier_conversation>\nUser:\nWhat is 2+2?\n\nAssistant:\n4\n",
			);
			expect(prefix?.endsWith("</earlier_conversation>\n\nNew message:\n")).toBe(true);
		});

		it("drops the oldest messages when the history is too long", async () => {
			const cwd = "/Users/test/project";
			await recordUserMessage(cwd, "s", "old ".repeat(30_000));
			await recordUserMessage(cwd, "s", "recent");

			const prefix = await buildHistoryPromptPrefix(sessionFilePath(cwd, "s"), "s");

			expect(prefix).toContain("Older messages are not included");
			expect(prefix).toContain("recent");
			expect(prefix).not.toContain("old old");
		});

		it("keeps the end of the newest message when it is too long itself", async () => {
			const cwd = "/Users/test/project";
			await recordUserMessage(cwd, "s", "hi");
			await recordUserMessage(cwd, "s", `start${"\u{1f600}".repeat(60_000)}the end`);

			const prefix = await buildHistoryPromptPrefix(sessionFilePath(cwd, "s"), "s");

			expect(prefix).toContain("Only the end of the newest message is included");
			expect(prefix).toMatch(/<earlier_conversation>\nUser:\n\u{1f600}/u);
			expect(prefix).toContain("the end\n</earlier_conversation>");
			expect(prefix).not.toContain("start");
			expect(prefix?.length).toBeLessThan(100_500);
		});

		it("returns undefined when there are no messages", async () => {
			const cwd = "/Users/test/project";
			await recordSessionMeta(cwd, "s", { modeId: "yolo" });

			expect(await buildHistoryPromptPrefix(sessionFilePath(cwd, "s"), "s")).toBeUndefined();
		});
	});

	describe("findSessionFile", () => {
		it("finds session file in expected location", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await recordUserMessage(cwd, sessionId, "Hello");

			const found = await findSessionFile(sessionId, cwd);
			expect(found).not.toBeNull();
			expect(found).toContain(sessionId);
		});

		it("returns null for non-existent session", async () => {
			const found = await findSessionFile("non-existent", "/Users/test");
			expect(found).toBeNull();
		});

		it("finds session file in different project directory", async () => {
			const originalCwd = "/Users/test/original";
			const sessionId = "test-session";

			await recordUserMessage(originalCwd, sessionId, "Hello");

			// Search from different cwd
			const found = await findSessionFile(sessionId, "/Users/test/other");
			expect(found).not.toBeNull();
		});
	});

	describe("listSessions", () => {
		it("returns empty array when no sessions exist", async () => {
			const sessions = await listSessions();
			expect(sessions).toEqual([]);
		});

		it("lists sessions with metadata", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await recordUserMessage(cwd, sessionId, "Hello world");
			await recordAssistantMessage(cwd, sessionId, "Hi there");

			const sessions = await listSessions();
			expect(sessions).toHaveLength(1);
			expect(sessions[0].sessionId).toBe(sessionId);
			expect(sessions[0].title).toBe("Hello world");
			expect(sessions[0].updatedAt).toBeDefined();
		});

		it("filters sessions by cwd", async () => {
			const cwd1 = "/Users/test/project1";
			const cwd2 = "/Users/test/project2";

			await recordUserMessage(cwd1, "session-1", "First project");
			await recordUserMessage(cwd2, "session-2", "Second project");

			const filtered = await listSessions(cwd1);
			expect(filtered).toHaveLength(1);
			expect(filtered[0].sessionId).toBe("session-1");
		});

		it("sorts sessions by updatedAt descending", async () => {
			const cwd = "/Users/test/project";

			await recordUserMessage(cwd, "session-old", "Old session");
			// Small delay to ensure different timestamps
			await new Promise((r) => setTimeout(r, 10));
			await recordUserMessage(cwd, "session-new", "New session");

			const sessions = await listSessions();
			expect(sessions[0].sessionId).toBe("session-new");
			expect(sessions[1].sessionId).toBe("session-old");
		});

		it("skips sessions without conversation messages", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "metadata-only";
			const filePath = sessionFilePath(cwd, sessionId);

			await ensureSessionDir(cwd);
			fs.writeFileSync(
				filePath,
				`${JSON.stringify({
					type: "session_meta",
					timestamp: new Date().toISOString(),
					sessionId,
					cwd,
					backendSessionId: "backend-1",
				})}\n`,
			);

			const sessions = await listSessions();
			expect(sessions).toHaveLength(0);
		});

		it("falls back to the first assistant message when user text is missing", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "assistant-title";

			await appendSessionEntry(cwd, sessionId, {
				type: "assistant",
				timestamp: new Date().toISOString(),
				sessionId,
				cwd,
				message: {
					role: "assistant",
					content: "Initial assistant message",
				},
			});

			const sessions = await listSessions();
			expect(sessions).toHaveLength(1);
			expect(sessions[0].title).toBe("Initial assistant message");
		});

		it("extracts title from array content in the first user message", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "array-title";

			await appendSessionEntry(cwd, sessionId, {
				type: "user",
				timestamp: new Date().toISOString(),
				sessionId,
				cwd,
				message: {
					role: "user",
					content: [{ type: "text", text: "Fix login bug" }],
				},
			});

			const sessions = await listSessions();
			expect(sessions).toHaveLength(1);
			expect(sessions[0].title).toBe("Fix login bug");
		});

		it("filters by exact cwd using per-entry metadata", async () => {
			const sharedEncodedPath = encodeProjectPath("/Users/test/a-b");
			const projectDir = path.join(tempDir, "sessions", sharedEncodedPath);
			fs.mkdirSync(projectDir, { recursive: true });

			fs.writeFileSync(
				path.join(projectDir, "sess-a-b.jsonl"),
				[
					JSON.stringify({ type: "init", sessionId: "sess-a-b" }),
					JSON.stringify({
						type: "user",
						sessionId: "sess-a-b",
						cwd: "/Users/test/a-b",
						message: { content: "A-B" },
					}),
				].join("\n"),
			);

			fs.writeFileSync(
				path.join(projectDir, "sess-a-slash-b.jsonl"),
				[
					JSON.stringify({ type: "init", sessionId: "sess-a-slash-b" }),
					JSON.stringify({
						type: "user",
						sessionId: "sess-a-slash-b",
						cwd: "/Users/test/a/b",
						message: { content: "A/B" },
					}),
				].join("\n"),
			);

			const sessions = await listSessions("/Users/test/a-b");
			expect(sessions).toHaveLength(1);
			expect(sessions[0].sessionId).toBe("sess-a-b");
			expect(sessions[0].cwd).toBe("/Users/test/a-b");
		});
	});

	describe("session store scan", () => {
		it("skips a dangling symlink and plain files", async () => {
			await recordUserMessage("/repo", "ok", "Hello");
			fs.symlinkSync("/does/not/exist", path.join(tempDir, "sessions", "0-dangling"));
			fs.writeFileSync(path.join(tempDir, "sessions", "0-file"), "");

			expect((await listSessions()).map((session) => session.sessionId)).toEqual(["ok"]);
			expect(await findSessionFile("ok", "/other")).toBe(sessionFilePath("/repo", "ok"));
		});

		it("lists and finds the sessions of the root directory", async () => {
			await recordUserMessage("/", "root", "Hello");
			await recordUserMessage("/repo", "other", "Hello");

			expect(await listSessions()).toHaveLength(2);
			expect((await listSessions("/")).map((session) => session.sessionId)).toEqual(["root"]);
			expect(await findSessionFile("root", "/other")).toBe(sessionFilePath("/", "root"));
		});

		it("ignores a trailing slash in the cwd filter", async () => {
			await recordUserMessage("/repo/", "slash", "Hello");
			await recordUserMessage("/repo", "plain", "Hello");

			expect(await listSessions("/repo")).toHaveLength(2);
			expect(await listSessions("/repo/")).toHaveLength(2);
		});

		it("finds and lists sessions in the directories of earlier versions", async () => {
			const longPath = `/${Array.from({ length: 8 }, () => "a".repeat(25)).join("/")}`;
			const legacyNames = new Map([
				["/work/project", "work-project-"],
				[longPath, longPath.slice(1).replaceAll("/", "-")],
				["C:\\work\\project", "C-\\work\\project"],
			]);
			for (const [cwd, legacyName] of legacyNames) {
				await recordUserMessage(cwd, "s1", "hello");
				const projectDir = path.dirname(sessionFilePath(cwd, "s1"));
				const legacyDir = path.join(tempDir, "sessions", legacyName);
				expect(legacyDir).not.toBe(projectDir);
				fs.renameSync(projectDir, legacyDir);

				expect(await listSessions(cwd)).toMatchObject([{ sessionId: "s1", cwd }]);
				expect(await findSessionFile("s1", cwd)).toBe(path.join(legacyDir, "s1.jsonl"));
				fs.rmSync(legacyDir, { recursive: true });
			}
		});

		it("lists a session once when it is split into two files", async () => {
			await recordUserMessage("/old", "s1", "hello");
			await recordUserMessage("/new", "s1", "again");
			fs.utimesSync(sessionFilePath("/old", "s1"), 1, 1);

			expect(await listSessions()).toMatchObject([{ sessionId: "s1", cwd: "/new" }]);
		});

		it("uses the next title when the first user message has no text", async () => {
			await recordUserMessage("/repo", "reply", "");
			await recordAssistantMessage("/repo", "reply", "Reply title");
			await recordUserMessage("/repo", "empty", " ");

			const titles = Object.fromEntries(
				(await listSessions()).map((session) => [session.sessionId, session.title]),
			);
			expect(titles).toEqual({ reply: "Reply title", empty: "[no title]" });
		});

		it("does not split a character when it shortens a title", () => {
			const title = sanitizeSessionTitle("a".repeat(124) + "\u{1f600}".repeat(3));
			expect(title).toBe(`${"a".repeat(124)}...`);
		});
	});

	describe("writes to one session", () => {
		const readLines = (filePath: string) =>
			fs.readFileSync(filePath, "utf-8").trimEnd().split("\n");

		it("keeps parallel large messages and metadata on separate lines", async () => {
			const message = "x".repeat(3 * 1024 * 1024);
			await Promise.all(
				[1, 2, 3].flatMap(() => [
					recordUserMessage("/repo", "s", message),
					recordSessionMeta("/repo", "s", { modeId: "plan" }),
					recordSessionMeta("/repo", "s", { modeId: "ask" }),
				]),
			);

			const types = readLines(sessionFilePath("/repo", "s")).map(
				(line) => (JSON.parse(line) as { type: string }).type,
			);
			const round = ["user", "session_meta", "session_meta"];
			expect(types).toEqual([...round, ...round, ...round]);
		});

		it("continues after a failed write", async () => {
			const blocked = path.join(tempDir, "file", "s.jsonl");
			fs.writeFileSync(path.join(tempDir, "file"), "");

			const failed = recordSessionTitle(blocked, "/repo", "s", "Title");
			const next = recordUserMessage("/repo", "s", "Hello");

			await expect(failed).rejects.toThrow();
			await next;
			expect(readLines(sessionFilePath("/repo", "s"))).toHaveLength(1);
		});

		it("moves a session after its pending writes", async () => {
			const oldPath = sessionFilePath("/old", "s");
			const write = recordUserMessage("/old", "s", "x".repeat(1024 * 1024));
			const move = moveSessionFile(oldPath, "/new", "s");
			const nextWrite = recordUserMessage("/new", "s", "Next");
			await Promise.all([write, move, nextWrite]);

			expect(await move).toBe(sessionFilePath("/new", "s"));
			expect(fs.existsSync(oldPath)).toBe(false);
			expect(readLines(sessionFilePath("/new", "s"))).toHaveLength(2);
			expect(await listSessions()).toMatchObject([{ sessionId: "s", cwd: "/new" }]);
		});

		it("does not touch a session that is already in place", async () => {
			await recordUserMessage("/repo", "s", "Hello");
			const filePath = sessionFilePath("/repo", "s");
			expect(await moveSessionFile(filePath, "/repo/", "s")).toBe(filePath);
			expect(readLines(filePath)).toHaveLength(1);
		});

		it("rejects when the file cannot be moved", async () => {
			await expect(
				moveSessionFile(sessionFilePath("/old", "missing"), "/new", "missing"),
			).rejects.toThrow(/ENOENT/);
		});
	});

	describe("replaySessionHistory", () => {
		it("emits notifications for user and assistant messages", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await recordUserMessage(cwd, sessionId, "Hello");
			await recordAssistantMessage(cwd, sessionId, "Hi there");

			const notifications: SessionNotification[] = [];
			const filePath = sessionFilePath(cwd, sessionId);

			await replaySessionHistory({
				sessionId,
				filePath,
				sendNotification: async (notification) => {
					notifications.push(notification);
				},
			});

			expect(notifications).toHaveLength(2);
			expect(notifications[0].update.sessionUpdate).toBe("user_message_chunk");
			expect(notifications[1].update.sessionUpdate).toBe("agent_message_chunk");
		});

		it("sends the stored message id of each assistant message", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";
			await recordUserMessage(cwd, sessionId, "Hello");
			await recordAssistantMessage(cwd, sessionId, "Hi there");
			await recordUserMessage(cwd, sessionId, "Again");
			await recordAssistantMessage(cwd, sessionId, "Hi again", "reply-2");

			const notifications: SessionNotification[] = [];
			await replaySessionHistory({
				sessionId,
				filePath: sessionFilePath(cwd, sessionId),
				sendNotification: async (notification) => {
					notifications.push(notification);
				},
			});

			expect(
				notifications.map((n) => (n.update as { messageId?: string }).messageId),
			).toEqual([undefined, "history-1", undefined, "reply-2"]);
		});

		it("skips entries with mismatched sessionId", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			// Write entry with different sessionId
			await appendSessionEntry(cwd, sessionId, {
				type: "user",
				timestamp: new Date().toISOString(),
				sessionId: "other-session",
				message: { role: "user", content: "Should be skipped" },
			});

			await appendSessionEntry(cwd, sessionId, {
				type: "user",
				timestamp: new Date().toISOString(),
				sessionId,
				message: { role: "user", content: "Should be included" },
			});

			const notifications: SessionNotification[] = [];
			const filePath = sessionFilePath(cwd, sessionId);

			await replaySessionHistory({
				sessionId,
				filePath,
				sendNotification: async (notification) => {
					notifications.push(notification);
				},
			});

			expect(notifications).toHaveLength(1);
		});

		it("handles array content in messages", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "test-session";

			await appendSessionEntry(cwd, sessionId, {
				type: "assistant",
				timestamp: new Date().toISOString(),
				sessionId,
				message: {
					role: "assistant",
					content: [{ type: "text", text: "Part 1" }, { text: "Part 2" }],
				},
			});

			const notifications: SessionNotification[] = [];
			const filePath = sessionFilePath(cwd, sessionId);

			await replaySessionHistory({
				sessionId,
				filePath,
				sendNotification: async (notification) => {
					notifications.push(notification);
				},
			});

			expect(notifications).toHaveLength(1);
			const update = notifications[0].update;
			expect(update).toMatchObject({
				sessionUpdate: "agent_message_chunk",
				content: { type: "text", text: "Part 1Part 2" },
			});
		});
	});

	describe("titles, deletion, and session ID validation", () => {
		it("prefers explicit session title over auto-derived user title", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "titled-session";
			await recordUserMessage(cwd, sessionId, "Original first prompt");
			const filePath = sessionFilePath(cwd, sessionId);
			await recordSessionTitle(filePath, cwd, sessionId, "Custom Title");

			expect((await readSessionMeta(filePath)).title).toBe("Custom Title");
			const listed = await listSessions(cwd);
			expect(listed.find((s) => s.sessionId === sessionId)?.title).toBe("Custom Title");
		});

		it("deletes session files idempotently", async () => {
			const cwd = "/Users/test/project";
			const sessionId = "delete-me";
			await recordUserMessage(cwd, sessionId, "Hello");
			const filePath = sessionFilePath(cwd, sessionId);
			await deleteSessionFile(filePath);
			expect(await findSessionFile(sessionId, cwd)).toBeNull();
			await expect(deleteSessionFile(filePath)).resolves.toBeUndefined();
		});

		it("rejects path traversal in session IDs", async () => {
			expect(() => sessionFilePath("/Users/test/project", "../escape")).toThrow(
				/Invalid session ID/,
			);
			expect(() => sessionFilePath("/Users/test/project", "a/b")).toThrow(
				/Invalid session ID/,
			);
			expect(await findSessionFile("../escape", "/Users/test/project")).toBeNull();
			expect(["", ".", "..", "a\\b", "a\0b"].filter(isSafeSessionId)).toEqual([]);
			expect(isSafeSessionId("0b7c1e.2-a")).toBe(true);
		});
	});
});
