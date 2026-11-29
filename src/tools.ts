import {
	PlanEntry,
	ToolCallContent,
	ToolCallLocation,
	ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import { isObject } from "./utils.js";

export interface CursorToolPayload {
	toolName: string;
	args: Record<string, unknown>;
	result?: Record<string, unknown>;
	rawKey: string;
}

export interface ToolInfo {
	title: string;
	kind: ToolKind;
	content: ToolCallContent[];
	locations?: ToolCallLocation[];
}

export interface ShellToolPresentation {
	title: string;
	content: ToolCallContent[];
	cwd?: string;
}

/** A Markdown code block with a fence longer than any fence in `text`. */
export function markdownEscape(text: string, language = ""): string {
	let fence = "```";
	for (const [m] of text.matchAll(/^```+/gm)) {
		while (m.length >= fence.length) {
			fence += "`";
		}
	}
	return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

export function extractCursorToolPayload(toolCall: unknown): CursorToolPayload | null {
	if (!isObject(toolCall)) {
		return null;
	}

	const keys = Object.keys(toolCall);
	if (keys.length === 0) {
		return null;
	}

	const rawKey = keys[0];
	const node = toolCall[rawKey];
	if (!isObject(node)) {
		return null;
	}

	const args = isObject(node.args) ? node.args : {};
	const result = isObject(node.result) ? node.result : undefined;

	return {
		toolName: rawKey,
		args,
		result,
		rawKey,
	};
}

export function baseToolName(name: string): string {
	return name.endsWith("ToolCall") ? name.slice(0, -"ToolCall".length) : name;
}

function stringArg(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringArrayArg(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string" && item.length > 0)
		: [];
}

function quoted(text: string): string {
	return `"${text.length > 80 ? `${text.slice(0, 77)}...` : text}"`;
}

function extractText(value: unknown): string | null {
	if (typeof value === "string" && value.length > 0) {
		return value;
	}

	if (Array.isArray(value)) {
		const parts = value
			.map((entry) => {
				if (typeof entry === "string") {
					return entry;
				}
				if (isObject(entry)) {
					if (typeof entry.text === "string") {
						return entry.text;
					}
					if (typeof entry.content === "string") {
						return entry.content;
					}
				}
				return null;
			})
			.filter((entry): entry is string => Boolean(entry));

		if (parts.length > 0) {
			return parts.join("\n");
		}
	}

	if (isObject(value)) {
		if (typeof value.text === "string" && value.text.length > 0) {
			return value.text;
		}
		if (typeof value.content === "string" && value.content.length > 0) {
			return value.content;
		}
		if (typeof value.message === "string" && value.message.length > 0) {
			return value.message;
		}
		if (typeof value.output === "string" && value.output.length > 0) {
			return value.output;
		}
	}

	return null;
}

function extractTextFromRecord(record: Record<string, unknown>): string | null {
	const interleaved = extractText(record.interleavedOutput);
	if (interleaved) {
		return interleaved;
	}

	const stdout = extractText(record.stdout);
	const stderr = extractText(record.stderr);

	if (stdout || stderr) {
		if (stdout && stderr) {
			return `${stdout}${stdout.endsWith("\n") ? "" : "\n"}${stderr}`;
		}
		return stdout ?? stderr ?? null;
	}

	const keys = [
		"content",
		"text",
		"output",
		"result",
		"message",
		"lines",
		"fileOutput",
		"fileOutputPath",
	];
	for (const key of keys) {
		const text = extractText(record[key]);
		if (text) {
			return text;
		}
	}

	return null;
}

function textContent(text: string): ToolCallContent[] {
	const shown =
		text.length > MAX_RESULT_TEXT_CHARS
			? `${text.slice(0, MAX_RESULT_TEXT_CHARS)}\n... ${text.length - MAX_RESULT_TEXT_CHARS} more characters`
			: text;
	return [
		{
			type: "content",
			content: {
				type: "text",
				text: markdownEscape(shown),
			},
		},
	];
}

export function extractToolResultOutputText(
	result: Record<string, unknown> | undefined,
): string | null {
	if (!result) {
		return null;
	}

	if (isObject(result.success)) {
		const successText = extractTextFromRecord(result.success);
		if (successText) {
			return successText;
		}
	}

	if (isObject(result.error)) {
		const errorText = extractTextFromRecord(result.error);
		if (errorText) {
			return errorText;
		}
	}

	if (isObject(result.rejected)) {
		const rejectedText = extractTextFromRecord(result.rejected);
		if (rejectedText) {
			return rejectedText;
		}
	}

	return extractTextFromRecord(result);
}

// Intentionally no shell-specific formatting here; ACP UI renders the tool output.

export function shellToolPresentation(
	args: Record<string, unknown>,
	terminalId?: string,
): ShellToolPresentation {
	const command = typeof args.command === "string" ? args.command : "";
	const description = typeof args.description === "string" ? args.description : "";
	const cd = stringArg(args.workingDirectory) ?? stringArg(args.cd);

	const content: ToolCallContent[] = [];
	if (terminalId) {
		content.push({
			type: "terminal",
			terminalId,
		});
	}
	if (!terminalId && description) {
		content.push({
			type: "content",
			content: { type: "text", text: description },
		});
	}

	return {
		title: command || "Shell",
		content,
		cwd: cd,
	};
}

export function toolInfoFromCursorToolCall(
	toolNameRaw: string,
	args: Record<string, unknown>,
): ToolInfo {
	const toolName = baseToolName(toolNameRaw);

	switch (toolName) {
		case "shell": {
			const shell = shellToolPresentation(args);
			return {
				kind: "execute",
				title: shell.title,
				content: shell.content,
			};
		}

		case "read": {
			const path = typeof args.path === "string" ? args.path : "";
			return {
				kind: "read",
				title: path ? `Read ${path}` : "Read",
				content: [],
				locations: path ? [{ path, line: 0 }] : [],
			};
		}

		case "edit": {
			const path = typeof args.path === "string" ? args.path : "";
			return {
				kind: "edit",
				title: path ? `Edit ${path}` : "Edit",
				content: [],
				locations: path ? [{ path }] : [],
			};
		}

		case "write": {
			const path = typeof args.path === "string" ? args.path : "";
			return {
				kind: "edit",
				title: path ? `Write ${path}` : "Write",
				content: [],
				locations: path ? [{ path }] : [],
			};
		}

		case "updateTodos": {
			return {
				kind: "think",
				title: "Update TODOs",
				content: [],
			};
		}

		case "readTodos":
			return { kind: "think", title: "Read TODOs", content: [] };

		case "grep": {
			const pattern = stringArg(args.pattern);
			const where = stringArg(args.path);
			return {
				kind: "search",
				title: pattern ? `Grep ${quoted(pattern)}${where ? ` in ${where}` : ""}` : "Grep",
				content: [],
				...(where ? { locations: [{ path: where }] } : {}),
			};
		}

		case "glob": {
			const pattern = stringArg(args.globPattern) ?? stringArg(args.pattern);
			const where = stringArg(args.targetDirectory);
			return {
				kind: "search",
				title: pattern
					? `Find ${quoted(pattern)}${where ? ` in ${where}` : ""}`
					: "Find files",
				content: [],
				...(where ? { locations: [{ path: where }] } : {}),
			};
		}

		case "ls": {
			const where = stringArg(args.path);
			return {
				kind: "search",
				title: where ? `List ${where}` : "List directory",
				content: [],
				...(where ? { locations: [{ path: where }] } : {}),
			};
		}

		case "semSearch": {
			const query = stringArg(args.query);
			return {
				kind: "search",
				title: query ? `Search ${quoted(query)}` : "Search the codebase",
				content: [],
			};
		}

		case "delete": {
			const path = stringArg(args.path);
			return {
				kind: "delete",
				title: path ? `Delete ${path}` : "Delete",
				content: [],
				locations: path ? [{ path }] : [],
			};
		}

		case "webSearch": {
			const term = stringArg(args.searchTerm) ?? stringArg(args.query);
			return {
				kind: "fetch",
				title: term ? `Search the web for ${quoted(term)}` : "Search the web",
				content: [],
			};
		}

		case "webFetch": {
			const url = stringArg(args.url);
			return { kind: "fetch", title: url ? `Fetch ${url}` : "Fetch", content: [] };
		}

		case "readLints": {
			const paths = stringArrayArg(args.paths);
			return {
				kind: "read",
				title: paths.length > 0 ? `Read lints of ${paths.join(", ")}` : "Read lints",
				content: [],
				locations: paths.map((path) => ({ path })),
			};
		}

		case "mcp": {
			const tool = stringArg(args.toolName) ?? stringArg(args.name);
			const provider = stringArg(args.providerIdentifier);
			return {
				kind: "other",
				title: tool ? (provider ? `${provider}: ${tool}` : tool) : "MCP tool",
				content: [],
			};
		}

		case "task":
			return { kind: "think", title: stringArg(args.description) ?? "Subagent", content: [] };

		case "createPlan":
			return { kind: "think", title: "Create plan", content: [] };

		case "generateImage":
			return { kind: "other", title: "Generate image", content: [] };

		case "applyAgentDiff":
			return { kind: "edit", title: "Apply changes", content: [] };

		default:
			return {
				kind: "other",
				title: toolName || toolNameRaw || "Tool",
				content: [],
			};
	}
}

export function maybeDiffContentFromMutationResult(
	args: Record<string, unknown>,
	result: Record<string, unknown> | undefined,
): ToolCallContent[] {
	if (!result) {
		return [];
	}

	const success = isObject(result.success) ? result.success : null;
	if (!success) {
		return [];
	}

	const path = typeof args.path === "string" ? args.path : undefined;
	const before =
		typeof success.beforeFullFileContent === "string" ? success.beforeFullFileContent : null;
	const after =
		typeof success.afterFullFileContent === "string" ? success.afterFullFileContent : null;
	const diffString = typeof success.diffString === "string" ? success.diffString : null;

	if (path && before !== null && after !== null) {
		return [
			{
				type: "diff",
				path,
				oldText: before,
				newText: after,
			},
		];
	}

	if (diffString) {
		const hunks = path ? diffContentFromUnifiedDiff(path, diffString) : [];
		if (hunks.length > 0) {
			return hunks;
		}
		return [
			{
				type: "content",
				content: {
					type: "text",
					text: markdownEscape(diffString),
				},
			},
		];
	}

	return [];
}

/**
 * ACP diff blocks for the hunks of a one-file unified diff, with the old and the new text
 * of each hunk. A new file has no old text.
 */
export function diffContentFromUnifiedDiff(path: string, diff: string): ToolCallContent[] {
	const lines = diff.split("\n");
	const newFile = lines.some((line) => line === "--- /dev/null");
	const blocks: ToolCallContent[] = [];
	let hunk: { oldLines: string[]; newLines: string[] } | undefined;
	const flush = () => {
		if (hunk) {
			blocks.push({
				type: "diff",
				path,
				oldText: newFile ? null : hunk.oldLines.join("\n"),
				newText: hunk.newLines.join("\n"),
			});
		}
		hunk = undefined;
	};
	for (const [index, line] of lines.entries()) {
		if (line.startsWith("@@")) {
			flush();
			hunk = { oldLines: [], newLines: [] };
		} else if (line.startsWith("--- ") && lines[index + 1]?.startsWith("+++ ")) {
			flush();
		} else if (hunk && line.startsWith("-")) {
			hunk.oldLines.push(line.slice(1));
		} else if (hunk && line.startsWith("+")) {
			hunk.newLines.push(line.slice(1));
		} else if (hunk && line.startsWith(" ")) {
			hunk.oldLines.push(line.slice(1));
			hunk.newLines.push(line.slice(1));
		} else if (hunk && line === "" && index < lines.length - 1) {
			hunk.oldLines.push("");
			hunk.newLines.push("");
		}
	}
	flush();
	return blocks;
}

/**
 * When the CLI includes enough data in the tool *args* (before the result arrives),
 * emit an ACP diff like codex-acp does on patch begin so clients can
 * show inline diff / pending-edit UI during the turn.
 */
export function provisionalDiffContentFromFileToolArgs(
	toolNameRaw: string,
	args: Record<string, unknown>,
): ToolCallContent[] {
	const toolName = baseToolName(toolNameRaw);
	const path = typeof args.path === "string" ? args.path : undefined;
	if (!path) {
		return [];
	}

	if (toolName === "write") {
		const newText =
			typeof args.fileText === "string"
				? args.fileText
				: typeof args.contents === "string"
					? args.contents
					: typeof args.content === "string"
						? args.content
						: undefined;
		if (newText === undefined) {
			return [];
		}
		const oldText =
			typeof args.previousContents === "string"
				? args.previousContents
				: typeof args.previousContent === "string"
					? args.previousContent
					: "";
		return [{ type: "diff", path, oldText, newText }];
	}

	if (toolName === "edit") {
		if (Array.isArray(args.edits)) {
			return args.edits.flatMap((edit): ToolCallContent[] =>
				isObject(edit) &&
				typeof edit.oldText === "string" &&
				typeof edit.newText === "string"
					? [{ type: "diff", path, oldText: edit.oldText, newText: edit.newText }]
					: [],
			);
		}
		const oldText = [args.oldText, args.old_string, args.oldString].find(
			(value): value is string => typeof value === "string",
		);
		const newText = [args.newText, args.new_string, args.newString].find(
			(value): value is string => typeof value === "string",
		);
		if (oldText !== undefined && newText !== undefined) {
			return [{ type: "diff", path, oldText, newText }];
		}
	}

	return [];
}

/** Keeps one tool result within a size that a client shows without delay. */
const MAX_RESULT_TEXT_CHARS = 100_000;
const MAX_RESULT_LINES = 500;

function limitLines(lines: string[]): string {
	return lines.length > MAX_RESULT_LINES
		? [...lines.slice(0, MAX_RESULT_LINES), `... ${lines.length - MAX_RESULT_LINES} more`].join(
				"\n",
			)
		: lines.join("\n");
}

function grepResultText(success: Record<string, unknown>): string | undefined {
	if (!isObject(success.workspaceResults)) {
		return undefined;
	}
	const lines: string[] = [];
	for (const entry of Object.values(success.workspaceResults)) {
		const output = isObject(entry) && isObject(entry.output) ? entry.output : undefined;
		for (const match of Array.isArray(output?.matches) ? output.matches : []) {
			if (isObject(match) && typeof match.file === "string") {
				const lineNumber =
					typeof match.lineNumber === "number" ? `:${match.lineNumber}` : "";
				lines.push(
					typeof match.line === "string"
						? `${match.file}${lineNumber}: ${match.line}`
						: match.file,
				);
			}
		}
		lines.push(...stringArrayArg(output?.files));
		for (const count of Array.isArray(output?.counts) ? output.counts : []) {
			if (isObject(count) && typeof count.file === "string") {
				lines.push(`${count.file}: ${String(count.count)}`);
			}
		}
	}
	return lines.length > 0 ? limitLines(lines) : "No matches";
}

function lsTreeLines(node: unknown, depth: number, lines: string[]): void {
	if (!isObject(node) || lines.length > MAX_RESULT_LINES) {
		return;
	}
	const indent = "  ".repeat(depth);
	for (const dir of Array.isArray(node.childrenDirs) ? node.childrenDirs : []) {
		if (isObject(dir) && typeof dir.absPath === "string") {
			lines.push(`${indent}${dir.absPath.split("/").filter(Boolean).pop() ?? dir.absPath}/`);
			lsTreeLines(dir, depth + 1, lines);
		}
	}
	for (const file of Array.isArray(node.childrenFiles) ? node.childrenFiles : []) {
		if (isObject(file) && typeof file.name === "string") {
			lines.push(`${indent}${file.name}`);
		}
	}
}

function lsResultText(success: Record<string, unknown>): string | undefined {
	if (!isObject(success.directoryTreeRoot)) {
		return undefined;
	}
	const lines: string[] = [];
	lsTreeLines(success.directoryTreeRoot, 0, lines);
	return lines.length > 0 ? limitLines(lines) : "Empty directory";
}

function lintResultText(success: Record<string, unknown>): string | undefined {
	if (!Array.isArray(success.fileDiagnostics)) {
		return undefined;
	}
	const lines: string[] = [];
	for (const file of success.fileDiagnostics) {
		if (!isObject(file) || typeof file.path !== "string") {
			continue;
		}
		for (const diagnostic of Array.isArray(file.diagnostics) ? file.diagnostics : []) {
			if (!isObject(diagnostic)) {
				continue;
			}
			const range = isObject(diagnostic.range) ? diagnostic.range : undefined;
			const start = isObject(range?.start) ? range.start : undefined;
			const line = typeof start?.line === "number" ? `:${start.line + 1}` : "";
			const severity =
				typeof diagnostic.severity === "string" ? diagnostic.severity : "issue";
			const message = typeof diagnostic.message === "string" ? diagnostic.message : "";
			lines.push(`${file.path}${line}: ${severity}: ${message}`.trimEnd());
		}
	}
	return lines.length > 0 ? limitLines(lines) : "No lint errors";
}

function mcpResultText(success: Record<string, unknown>): string | undefined {
	if (!Array.isArray(success.content)) {
		return undefined;
	}
	const texts = success.content.flatMap((item) =>
		isObject(item) && isObject(item.text) && typeof item.text.text === "string"
			? [item.text.text]
			: [],
	);
	return texts.length > 0 ? texts.join("\n\n") : undefined;
}

/** Readable text for the result of a tool that returns structured data. */
function structuredResultText(
	toolName: string,
	success: Record<string, unknown>,
): string | undefined {
	switch (toolName) {
		case "grep":
			return grepResultText(success);
		case "glob": {
			const files = stringArrayArg(success.files);
			return files.length > 0 ? limitLines(files) : "No files";
		}
		case "ls":
			return lsResultText(success);
		case "readLints":
			return lintResultText(success);
		case "semSearch":
			return typeof success.results === "string" ? success.results : undefined;
		case "mcp":
			return mcpResultText(success);
		default:
			return undefined;
	}
}

function genericResultContent(result: Record<string, unknown> | undefined): ToolCallContent[] {
	if (!result) {
		return [];
	}

	if (isObject(result.success)) {
		const success = result.success;
		const text = extractTextFromRecord(success);
		if (text) {
			return textContent(text);
		}
	}

	if (isObject(result.error)) {
		const error = result.error;
		const text = extractTextFromRecord(error);
		if (text) {
			return textContent(text);
		}
	}

	if (isObject(result.rejected)) {
		const rejected = result.rejected;
		const command = typeof rejected.command === "string" ? rejected.command : "tool";
		const reason = extractTextFromRecord(rejected);
		return [
			{
				type: "content",
				content: {
					type: "text",
					text: markdownEscape(
						reason ? `Rejected: ${command}\n${reason}` : `Rejected: ${command}`,
					),
				},
			},
		];
	}

	const topLevelText = extractTextFromRecord(result);
	if (topLevelText) {
		return textContent(topLevelText);
	}

	return textContent(JSON.stringify(result, null, 2));
}

export function toolUpdateFromCursorToolResult(
	toolNameRaw: string,
	args: Record<string, unknown>,
	result: Record<string, unknown> | undefined,
	terminalId?: string,
): { content?: ToolCallContent[]; locations?: ToolCallLocation[] } {
	const toolName = baseToolName(toolNameRaw);

	switch (toolName) {
		case "shell": {
			if (terminalId) {
				return {
					content: [{ type: "terminal", terminalId }],
				};
			}
			const outputText = extractToolResultOutputText(result);
			return {
				content: textContent(outputText ?? "Command completed with no output."),
			};
		}

		case "edit":
		case "write": {
			const content = maybeDiffContentFromMutationResult(args, result);
			const path = typeof args.path === "string" ? args.path : undefined;
			return {
				content,
				locations: path ? [{ path }] : undefined,
			};
		}

		case "createPlan": {
			const planText = typeof args.plan === "string" ? args.plan : undefined;
			if (isObject(result?.success) && planText) {
				return {
					content: [{ type: "content", content: { type: "text", text: planText } }],
				};
			}
			return { content: genericResultContent(result) };
		}

		case "task":
		case "updateTodos":
		case "readTodos":
			// The subagent messages and the plan update show these results.
			return { content: isObject(result?.success) ? [] : genericResultContent(result) };

		default: {
			const structured = isObject(result?.success)
				? structuredResultText(toolName, result.success)
				: undefined;
			return {
				content:
					structured !== undefined
						? textContent(structured)
						: genericResultContent(result),
			};
		}
	}
}

export function isRejectedToolResult(result: Record<string, unknown> | undefined): boolean {
	if (!result || !isObject(result)) {
		return false;
	}
	return isObject(result.rejected);
}

/** The plan from the todo list in the result, or in the arguments when the result has none. */
export function planEntriesFromCursorTodos(
	result: Record<string, unknown> | undefined,
	args: Record<string, unknown> = {},
): PlanEntry[] {
	const success = result && isObject(result.success) ? result.success : null;
	const todos =
		success && Array.isArray(success.todos)
			? success.todos
			: Array.isArray(args.todos)
				? args.todos
				: [];

	return todos
		.filter((todo): todo is Record<string, unknown> => isObject(todo))
		.map((todo) => ({
			content: typeof todo.content === "string" ? todo.content : "Untitled task",
			status: mapTodoStatus(typeof todo.status === "string" ? todo.status : ""),
			priority: "medium",
		}));
}

function mapTodoStatus(status: string): "pending" | "in_progress" | "completed" {
	switch (status) {
		case "TODO_STATUS_COMPLETED":
		case "completed":
		// ACP plans have no cancelled state, and a cancelled task needs no more work.
		case "TODO_STATUS_CANCELLED":
		case "cancelled":
			return "completed";
		case "TODO_STATUS_IN_PROGRESS":
		case "in_progress":
		case "inProgress":
			return "in_progress";
		case "TODO_STATUS_PENDING":
		case "pending":
		default:
			return "pending";
	}
}
