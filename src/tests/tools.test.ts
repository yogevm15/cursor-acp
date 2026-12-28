import { describe, expect, it } from "vitest";
import { ToolCallContent } from "@agentclientprotocol/sdk/unstable";
import {
	diffContentFromUnifiedDiff,
	markdownEscape,
	maybeDiffContentFromMutationResult,
	shellToolPresentation,
	toolInfoFromCursorToolCall,
	toolUpdateFromCursorToolResult,
	truncateResultText,
} from "../tools.js";

function textFromContent(content: ToolCallContent[] | undefined): string {
	const first = content?.[0];
	if (
		first &&
		first.type === "content" &&
		first.content?.type === "text" &&
		typeof first.content.text === "string"
	) {
		return first.content.text;
	}
	return "";
}

describe("toolUpdateFromCursorToolResult", () => {
	it("builds terminal content for shell tool presentation", () => {
		const shell = shellToolPresentation(
			{
				command: "pnpm lint",
				description: "Lint the workspace",
				cd: "/repo",
			},
			"terminal-1",
		);

		expect(shell.title).toBe("pnpm lint");
		expect(shell.cwd).toBe("/repo");
		expect(shell.content).toEqual([{ type: "terminal", terminalId: "terminal-1" }]);
	});

	it("falls back to content/text fields", () => {
		const update = toolUpdateFromCursorToolResult(
			"readToolCall",
			{ path: "/tmp/file" },
			{
				success: {
					content: "hello world",
				},
			},
		);

		const text = textFromContent(update.content);
		expect(text).toContain("hello world");
	});

	it("builds diff content for write tool results like edit", () => {
		const diff = maybeDiffContentFromMutationResult(
			{ path: "/p/x.txt" },
			{
				success: {
					beforeFullFileContent: "a\n",
					afterFullFileContent: "b\n",
				},
			},
		);
		expect(diff).toEqual([{ type: "diff", path: "/p/x.txt", oldText: "a\n", newText: "b\n" }]);

		const update = toolUpdateFromCursorToolResult(
			"writeToolCall",
			{ path: "/p/x.txt" },
			{
				success: {
					beforeFullFileContent: "old",
					afterFullFileContent: "new",
				},
			},
		);
		expect(update.content).toEqual([
			{ type: "diff", path: "/p/x.txt", oldText: "old", newText: "new" },
		]);
		expect(update.locations).toEqual([{ path: "/p/x.txt" }]);
	});

	it("shows why an edit failed or was rejected", () => {
		const args = { path: "/p/x.txt" };
		const failed = toolUpdateFromCursorToolResult("editToolCall", args, {
			error: { message: "The string to replace was not found", path: "/p/x.txt" },
		});
		expect(textFromContent(failed.content)).toBe(
			"```\nThe string to replace was not found\n```",
		);
		expect(failed.locations).toEqual([{ path: "/p/x.txt" }]);

		const rejected = toolUpdateFromCursorToolResult("editToolCall", args, {
			rejected: { message: "Not allowed" },
		});
		expect(textFromContent(rejected.content)).toBe("```\nRejected: edit\nNot allowed\n```");
	});

	it("keeps the provisional diff when a write result has no diff", () => {
		const update = toolUpdateFromCursorToolResult(
			"writeToolCall",
			{ path: "/p/x.txt", fileText: "hello" },
			{ success: { path: "/p/x.txt", linesCreated: 1, fileSize: 5 } },
		);
		expect(update).toEqual({ locations: [{ path: "/p/x.txt" }] });
	});

	it("shows the text and the images of an MCP result", () => {
		const mcpContent = (content: unknown[]) =>
			toolUpdateFromCursorToolResult("mcpToolCall", {}, { success: { content } }).content;

		expect(
			mcpContent([
				{ text: { text: "Page loaded" } },
				{ image: { data: "iVBORw0=", mimeType: "image/jpeg" } },
				{ image: { data: "AAAA" } },
			]),
		).toEqual([
			{ type: "content", content: { type: "text", text: "```\nPage loaded\n```" } },
			{
				type: "content",
				content: { type: "image", data: "iVBORw0=", mimeType: "image/jpeg" },
			},
			{ type: "content", content: { type: "image", data: "AAAA", mimeType: "image/png" } },
		]);
		expect(mcpContent([])).toEqual([]);
	});

	it.each([
		["read", { content: "", totalLines: 0, fileSize: 0 }, "Empty file"],
		["read", { content: "", totalLines: 0, fileSize: 512 }, "No text content"],
		["grep", {}, "No matches"],
		[
			"grep",
			{ activeEditorResult: { type: "files", output: { files: ["a.ts"], count: 1 } } },
			"a.ts",
		],
		["semSearch", { results: "" }, "No results"],
		[
			"ls",
			{ directoryTreeRoot: { childrenDirs: [{ absPath: "C:\\w\\src", childrenDirs: [] }] } },
			"src/",
		],
	])("shows readable text for the %s result %j", (toolName, success, expected) => {
		const update = toolUpdateFromCursorToolResult(`${toolName}ToolCall`, {}, { success });
		expect(textFromContent(update.content)).toBe(`\`\`\`\n${expected}\n\`\`\``);
	});

	it("does not dump a success without readable text", () => {
		expect(
			toolUpdateFromCursorToolResult("deleteToolCall", {}, { success: { fileSize: 12 } }),
		).toEqual({ content: [] });
	});

	it("shows the path of a generated image", () => {
		const update = toolUpdateFromCursorToolResult(
			"generateImageToolCall",
			{ description: "A cat" },
			{ success: { filePath: "/w/cat.png" } },
		);
		expect(textFromContent(update.content)).toContain("/w/cat.png");
		expect(update.locations).toEqual([{ path: "/w/cat.png" }]);
	});

	it("shows the subagent reply only to a client without subagent support", () => {
		const result = {
			success: {
				conversationSteps: [
					{ assistantMessage: { text: "Looking" } },
					{ toolCall: {} },
					{ assistantMessage: { text: "Answer 42" } },
				],
				isBackground: false,
			},
		};
		expect(toolUpdateFromCursorToolResult("taskToolCall", {}, result).content).toEqual([
			{ type: "content", content: { type: "text", text: "Answer 42" } },
		]);
		expect(
			toolUpdateFromCursorToolResult("taskToolCall", {}, result, { supportsSubagents: true })
				.content,
		).toEqual([]);
	});
});

describe("tool text helpers", () => {
	it("uses a fence longer than an indented fence in the text", () => {
		const text = "1. Run:\n   ```bash\n   ls\n   ```\n";
		expect(markdownEscape(text)).toBe(`\`\`\`\`\n${text}\`\`\`\``);
	});

	it("does not split an emoji when it cuts a title or a result", () => {
		const { title } = toolInfoFromCursorToolCall("grepToolCall", {
			pattern: `${"a".repeat(76)}\u{1F600}${"b".repeat(10)}`,
		});
		expect(title).toBe(`Grep "${"a".repeat(76)}..."`);

		const kept = "a".repeat(99_999);
		expect(truncateResultText(`${kept}\u{1F600}bc`)).toBe(`${kept}\n... 4 more characters`);
	});

	it("reports a read location without a line", () => {
		expect(toolInfoFromCursorToolCall("readToolCall", { path: "/a.ts" }).locations).toEqual([
			{ path: "/a.ts" },
		]);
	});

	it("keeps changed lines that look like a file header inside a hunk", () => {
		const diff = [
			"--- a/q.sql",
			"+++ b/q.sql",
			"@@ -1,3 +1,3 @@",
			" select 1",
			"--- old",
			"+++ new",
			" tail",
			"--- a/other.sql",
			"+++ b/other.sql",
			"@@ -1 +1 @@",
			"-a",
			"+b",
		].join("\n");
		expect(diffContentFromUnifiedDiff("/q.sql", diff)).toEqual([
			{
				type: "diff",
				path: "/q.sql",
				oldText: "select 1\n-- old\ntail",
				newText: "select 1\n++ new\ntail",
			},
			{ type: "diff", path: "/q.sql", oldText: "a", newText: "b" },
		]);
	});
});
