import {
	PlanEntry,
	ToolCallContent,
	ToolCallLocation,
	ToolKind,
} from "@agentclientprotocol/sdk/unstable";
import { isObject, truncateText } from "./utils.js";

/** Keeps one tool result within a size that a client shows without delay. */
const MAX_RESULT_TEXT_CHARS = 100_000;
const MAX_RESULT_LINES = 500;

export interface CursorToolPayload {
	toolName: string;
	args: Record<string, unknown>;
	result?: Record<string, unknown>;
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
	// Markdown accepts up to three spaces before a fence.
	for (const [, run] of text.matchAll(/^ {0,3}(`{3,})/gm)) {
		if (run.length >= fence.length) {
			fence = "`".repeat(run.length + 1);
		}
	}
	return `${fence}${language}\n${text}${text.endsWith("\n") ? "" : "\n"}${fence}`;
}

export function extractCursorToolPayload(toolCall: unknown): CursorToolPayload | null {
	if (!isObject(toolCall)) {
		return null;
	}

	const [entry] = Object.entries(toolCall);
	if (!entry) {
		return null;
	}
	const [toolName, node] = entry;
	if (!isObject(node)) {
		return null;
	}

	return {
		toolName,
		args: isObject(node.args) ? node.args : {},
		result: isObject(node.result) ? node.result : undefined,
	};
}

export function baseToolName(name: string): string {
	return name.endsWith("ToolCall") ? name.slice(0, -"ToolCall".length) : name;
}

/** A string without outer whitespace; `undefined` when empty. */
export function stringArg(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function stringArrayArg(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string" && item.length > 0)
		: [];
}

function quoted(text: string): string {
	return `"${text.length > 80 ? `${truncateText(text, 77)}...` : text}"`;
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
		"reason",
	];
	for (const key of keys) {
		const text = extractText(record[key]);
		if (text) {
			return text;
		}
	}

	return null;
}

/** Cuts a tool result that is too long for a client, with a note about the omitted part. */
export function truncateResultText(text: string): string {
	const shown = truncateText(text, MAX_RESULT_TEXT_CHARS);
	const omitted = text.length - shown.length;
	return omitted > 0 ? `${shown}\n... ${omitted} more characters` : text;
}

function plainTextContent(text: string): ToolCallContent[] {
	return [{ type: "content", content: { type: "text", text } }];
}

function textContent(text: string): ToolCallContent[] {
	return plainTextContent(markdownEscape(truncateResultText(text)));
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

/** The final reply of a subagent. SDK results have it in the last assistant step. */
export function taskReplyText(result: Record<string, unknown> | undefined): string | null {
	const steps = isObject(result?.success) ? result.success.conversationSteps : undefined;
	const replies = (Array.isArray(steps) ? steps : []).flatMap((step) =>
		isObject(step) && isObject(step.assistantMessage)
			? (stringArg(step.assistantMessage.text) ?? [])
			: [],
	);
	return replies.at(-1) ?? extractToolResultOutputText(result);
}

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
		content.push(...plainTextContent(description));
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
				locations: path ? [{ path }] : [],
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
		return textContent(diffString);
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
	let hunk:
		| { oldLines: string[]; newLines: string[]; oldCount: number; newCount: number }
		| undefined;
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
			const counts = /^@@ -\d+(?:,(\d+))? \+\d+(?:,(\d+))? @@/.exec(line);
			hunk = {
				oldLines: [],
				newLines: [],
				oldCount: counts ? Number(counts[1] ?? 1) : 0,
				newCount: counts ? Number(counts[2] ?? 1) : 0,
			};
		} else if (
			line.startsWith("--- ") &&
			lines[index + 1]?.startsWith("+++ ") &&
			// Inside a hunk these are a removed `-- ` line and an added `++ ` line.
			(!hunk ||
				(hunk.oldLines.length >= hunk.oldCount && hunk.newLines.length >= hunk.newCount))
		) {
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

function limitLines(lines: string[]): string {
	return lines.length > MAX_RESULT_LINES
		? [...lines.slice(0, MAX_RESULT_LINES), `... ${lines.length - MAX_RESULT_LINES} more`].join(
				"\n",
			)
		: lines.join("\n");
}

function grepResultText(success: Record<string, unknown>): string {
	const entries = [
		...(isObject(success.workspaceResults) ? Object.values(success.workspaceResults) : []),
		success.activeEditorResult,
	];
	const lines: string[] = [];
	for (const entry of entries) {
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
			lines.push(
				`${indent}${dir.absPath.split(/[\\/]/).filter(Boolean).pop() ?? dir.absPath}/`,
			);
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

/** A text block or an image for each content item of an MCP result. */
function mcpResultContent(success: Record<string, unknown>): ToolCallContent[] | undefined {
	if (!Array.isArray(success.content)) {
		return undefined;
	}
	const content = success.content.flatMap((item): ToolCallContent[] => {
		if (!isObject(item)) {
			return [];
		}
		if (isObject(item.text) && typeof item.text.text === "string") {
			return textContent(item.text.text);
		}
		if (isObject(item.image) && typeof item.image.data === "string") {
			const mimeType = stringArg(item.image.mimeType) ?? "image/png";
			return [
				{
					type: "content",
					content: { type: "image", data: item.image.data, mimeType },
				},
			];
		}
		return [];
	});
	return content.length > 0 || success.content.length === 0 ? content : undefined;
}

/** Readable text for the result of a tool that returns structured data. */
function structuredResultText(
	toolName: string,
	success: Record<string, unknown>,
): string | undefined {
	switch (toolName) {
		case "read":
			if (success.content !== "") {
				return undefined;
			}
			return success.fileSize === 0 ? "Empty file" : "No text content";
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
			return typeof success.results === "string"
				? success.results || "No results"
				: undefined;
		default:
			return undefined;
	}
}

function genericResultContent(
	toolName: string,
	result: Record<string, unknown> | undefined,
): ToolCallContent[] {
	if (!result) {
		return [];
	}

	if (isObject(result.rejected)) {
		const { rejected } = result;
		const subject = stringArg(rejected.command) ?? stringArg(rejected.path) ?? toolName;
		const reason = extractTextFromRecord(rejected);
		return textContent(`Rejected: ${subject}${reason ? `\n${reason}` : ""}`);
	}

	const text = extractToolResultOutputText(result);
	if (text) {
		return textContent(text);
	}
	// The raw output of the tool call shows a success without readable text.
	return isObject(result.success) ? [] : textContent(JSON.stringify(result, null, 2));
}

/** Everything but shell results, which depend on the terminal support of the client. */
export function toolUpdateFromCursorToolResult(
	toolNameRaw: string,
	args: Record<string, unknown>,
	result: Record<string, unknown> | undefined,
	options: { supportsSubagents?: boolean } = {},
): { content?: ToolCallContent[]; locations?: ToolCallLocation[] } {
	const toolName = baseToolName(toolNameRaw);
	const success = isObject(result?.success) ? result.success : undefined;

	switch (toolName) {
		case "edit":
		case "write": {
			const content =
				isObject(result?.error) || isObject(result?.rejected)
					? genericResultContent(toolName, result)
					: maybeDiffContentFromMutationResult(args, result);
			const path = typeof args.path === "string" ? args.path : undefined;
			return {
				// An empty list would remove the diff that the client got at the start.
				...(content.length > 0 ? { content } : {}),
				...(path ? { locations: [{ path }] } : {}),
			};
		}

		case "createPlan":
			return {
				content:
					success && typeof args.plan === "string" && args.plan
						? plainTextContent(args.plan)
						: genericResultContent(toolName, result),
			};

		case "generateImage": {
			const path = stringArg(success?.filePath);
			return path
				? { content: textContent(path), locations: [{ path }] }
				: { content: genericResultContent(toolName, result) };
		}

		case "task": {
			if (!success) {
				return { content: genericResultContent(toolName, result) };
			}
			// The subagent messages show the reply to a client that supports them.
			const reply = options.supportsSubagents ? null : taskReplyText(result);
			return { content: reply ? plainTextContent(truncateResultText(reply)) : [] };
		}

		case "updateTodos":
		case "readTodos":
			// The plan update shows these results.
			return { content: success ? [] : genericResultContent(toolName, result) };

		case "mcp":
			return {
				content:
					(success && mcpResultContent(success)) ??
					genericResultContent(toolName, result),
			};

		default: {
			const structured = success && structuredResultText(toolName, success);
			return {
				content:
					structured !== undefined
						? textContent(structured)
						: genericResultContent(toolName, result),
			};
		}
	}
}

export function isRejectedToolResult(result: Record<string, unknown> | undefined): boolean {
	return isObject(result?.rejected);
}

/**
 * The plan from the todo list in the result, or in the arguments when the result has none.
 * Returns `undefined` when neither has a list.
 */
export function planEntriesFromCursorTodos(
	result: Record<string, unknown> | undefined,
	args: Record<string, unknown>,
): PlanEntry[] | undefined {
	const resultTodos = isObject(result?.success) ? result.success.todos : undefined;
	const todos = [resultTodos, args.todos].find((list): list is unknown[] => Array.isArray(list));

	return todos
		?.filter((todo): todo is Record<string, unknown> => isObject(todo))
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
