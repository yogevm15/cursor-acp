import { AvailableCommand } from "@agentclientprotocol/sdk/unstable";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { CursorAuthClient } from "./auth.js";
import { collectFiles, firstHeading, parseFrontmatter } from "./markdown-files.js";
import { isKnownModelId, resolveModelId } from "./model-id.js";
import type { CursorModelDescriptor } from "./model-types.js";
import {
	ADVERTISED_MODE_IDS,
	modeDisplayName,
	normalizeModeId,
	SessionModeId,
} from "./settings.js";
import { CustomSkill, resolveSkillPrompt } from "./skills.js";
import { errorMessage } from "./utils.js";
import { adapterVersion, adapterVersionDetails } from "./version.js";

export interface SlashSessionState {
	modelId?: string;
	modeId: SessionModeId;
}

export interface CustomSlashCommand {
	name: string;
	description: string;
	argumentHint?: string;
	template: string;
	sourcePath: string;
}

export interface SlashCommandContext {
	session: SlashSessionState;
	auth: CursorAuthClient;
	listModels: () => Promise<CursorModelDescriptor[]>;
	availableCommands?: AvailableCommand[];
	onModeChanged?: (modeId: SessionModeId) => Promise<void>;
	/** Gets the ID as the user typed it, which can name parameter values. */
	onModelChanged?: (modelId: string) => Promise<void>;
	/** Cancels the wait for the browser in `/login`. */
	signal?: AbortSignal;
	/** Called after `/login` or `/logout`. */
	onLoginChanged?: (change: "login" | "logout") => void | Promise<void>;
	/** Called when `/login` finds a valid login, which can be from outside the adapter. */
	onLoginFound?: () => void;
	/** Called by `/summarize` (or `/compact`) to compact conversation context. */
	onSummarize?: () => Promise<string>;
}

export interface SlashCommandResult {
	handled: boolean;
	responseText?: string;
}

const BUILTIN_SLASH_COMMANDS: AvailableCommand[] = [
	{ name: "help", description: "Show adapter slash commands", input: null },
	{
		name: "model",
		description: "Get or set active model",
		input: { hint: "<model-id>" },
	},
	{
		name: "mode",
		description: "Get or set active mode",
		input: { hint: "<mode-id>" },
	},
	{ name: "login", description: "Sign in to the Cursor SDK", input: null },
	{ name: "logout", description: "Sign out of the Cursor SDK", input: null },
	{ name: "status", description: "Show login status", input: null },
	{
		name: "summarize",
		description: "Summarize the conversation to free context",
		input: null,
	},
	{
		name: "compact",
		description: "Summarize the conversation to free context",
		input: null,
	},
	{
		name: "version",
		description: `Show adapter version and build time (${adapterVersion()})`,
		input: null,
	},
];

export function normalizeSlashCommandName(commandName: string): string {
	const trimmed = commandName.trim().replace(/^\/+/, "");
	const withoutMcpSuffix = trimmed.replace(/\s+\(MCP\)$/i, "");
	return withoutMcpSuffix.replace(/^mcp:/i, "");
}

/** True for a command that the adapter answers itself, such as `/model`. */
export function isBuiltInSlashCommand(commandName: string): boolean {
	const normalized = normalizeSlashCommandName(commandName).toLowerCase();
	return BUILTIN_SLASH_COMMANDS.some((command) => command.name === normalized);
}

/**
 * Commands for the client: custom commands, then skills, then the adapter's own commands.
 * The adapter answers its own commands first, so a custom command with such a name can
 * never run and is left out. A skill with such a name is reachable as `skill:<name>`.
 */
export function mergeAvailableSlashCommands(
	customCommands: CustomSlashCommand[] = [],
	skills: CustomSkill[] = [],
): AvailableCommand[] {
	const candidates: AvailableCommand[] = [
		...customCommands
			.filter((command) => !isBuiltInSlashCommand(command.name))
			.map((command) => ({
				name: command.name,
				description: command.description,
				input: command.argumentHint ? { hint: command.argumentHint } : null,
			})),
		...skills.map((skill) => ({
			name: isBuiltInSlashCommand(skill.name) ? `skill:${skill.name}` : skill.name,
			description: `${skill.description} (${skill.origin} skill)`,
			input: null,
		})),
		...BUILTIN_SLASH_COMMANDS,
	];

	const byName = new Map<string, AvailableCommand>();
	for (const command of candidates) {
		const key = normalizeSlashCommandName(command.name).toLowerCase();
		if (!byName.has(key)) {
			byName.set(key, command);
		}
	}
	return [...byName.values()];
}

function formatSlashCommand(command: AvailableCommand): string {
	const name = command.name.startsWith("/") ? command.name : `/${command.name}`;
	return command.input?.hint ? `${name} ${command.input.hint}` : name;
}

/** The path below the command folder without `.md`; a command ends at the first space. */
function commandNameFromPath(filePath: string, root: string): string {
	return path
		.relative(root, filePath)
		.slice(0, -".md".length)
		.split(path.sep)
		.join("/")
		.replace(/\s+/g, "-");
}

async function readCustomCommand(
	filePath: string,
	root: string,
): Promise<CustomSlashCommand | null> {
	const raw = await fs.readFile(filePath, "utf8");
	const { metadata, body } = parseFrontmatter(raw);
	const template = body.trim();
	if (!template) {
		return null;
	}

	return {
		name: commandNameFromPath(filePath, root),
		description:
			metadata.description ??
			firstHeading(template) ??
			`Custom command from ${path.basename(filePath)}`,
		argumentHint:
			metadata["argument-hint"] ??
			metadata["arguments"] ??
			metadata["input-hint"] ??
			metadata["argumenthint"],
		template,
		sourcePath: filePath,
	};
}

export async function loadCustomSlashCommands(
	workspace: string,
	homeDirectory: string = os.homedir(),
): Promise<CustomSlashCommand[]> {
	const commandRoots = [workspace, homeDirectory].flatMap((dir) => [
		path.join(dir, ".cursor", "commands"),
		path.join(dir, ".agents", "commands"),
	]);

	const byName = new Map<string, CustomSlashCommand>();
	for (const root of commandRoots) {
		const files = await collectFiles(root, (name) => name.toLowerCase().endsWith(".md"));
		for (const file of files) {
			const command = await readCustomCommand(file, root).catch(() => null);
			const key = command && normalizeSlashCommandName(command.name).toLowerCase();
			if (command && key && !byName.has(key)) {
				byName.set(key, command);
			}
		}
	}

	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function splitSlashArgs(args: string): string[] {
	return Array.from(
		args.matchAll(/"([^"]*)"|'([^']*)'|`([^`]*)`|(\S+)/g),
		(match) => match[1] ?? match[2] ?? match[3] ?? match[4] ?? "",
	);
}

/**
 * Fills `$ARGUMENTS` and `$1` to `$9`; `$$` is a literal dollar sign. Arguments go after a
 * template that has no placeholder.
 */
function applyCustomCommandArgs(template: string, args: string): string {
	const trimmedArgs = args.trim();
	const tokens = splitSlashArgs(trimmedArgs);
	let hasPlaceholder = false;
	const prompt = template.replace(/\$(\$|ARGUMENTS|[1-9]\b)/g, (_match, name: string) => {
		if (name === "$") {
			return "$";
		}
		hasPlaceholder = true;
		return name === "ARGUMENTS" ? trimmedArgs : (tokens[Number(name) - 1] ?? "");
	});
	return (hasPlaceholder ? prompt : `${prompt.trimEnd()}\n\n${trimmedArgs}`).trim();
}

export function resolveCustomSlashCommandPrompt(
	commandName: string,
	args: string,
	customCommands: CustomSlashCommand[],
): string | null {
	const normalized = normalizeSlashCommandName(commandName).toLowerCase();
	const command = customCommands.find(
		(item) => normalizeSlashCommandName(item.name).toLowerCase() === normalized,
	);
	if (!command) {
		return null;
	}
	return applyCustomCommandArgs(command.template, args);
}

export function resolveSkillSlashCommandPrompt(
	commandName: string,
	args: string,
	skills: CustomSkill[],
): string | null {
	const template = resolveSkillPrompt(commandName, skills);
	if (template === null) {
		return null;
	}
	const trimmedArgs = args.trim();
	return trimmedArgs ? `${template}\n\n${trimmedArgs}` : template;
}

export function parseModelListOutput(output: string): CursorModelDescriptor[] {
	return output.split(/\r?\n/).flatMap((line) => {
		const match = line.trim().match(/^(\S+)\s+-\s+(.+)$/);
		if (!match) {
			return [];
		}
		const [, modelId, label] = match as [string, string, string];
		return [
			{
				modelId,
				name: label.replace(/\(current\)/gi, "").trim(),
				current: /\(current\)/i.test(label),
			},
		];
	});
}

async function loginStatusText(auth: CursorAuthClient): Promise<string> {
	try {
		const status = await auth.status();
		if (status.loggedIn) {
			return `Logged in as ${status.account}`;
		}
		return status.rejectedKey
			? `Not logged in: Cursor rejected the key from ${status.rejectedKey}`
			: "Not logged in";
	} catch (error) {
		return `Unable to check the login status: ${errorMessage(error)}`;
	}
}

async function login({
	auth,
	signal,
	onLoginChanged,
	onLoginFound,
}: SlashCommandContext): Promise<string> {
	try {
		const before = await auth.status({ verify: true, signal });
		if (before.loggedIn) {
			onLoginFound?.();
			return `Already logged in as ${before.account}`;
		}
		if (before.rejectedKey) {
			return `Cursor rejected the key from ${before.rejectedKey}. A login cannot replace this key. Replace or remove it, then restart the adapter.`;
		}
		await (signal ? auth.login({ signal }) : auth.login());
		await onLoginChanged?.("login");
		const after = await auth.status();
		return after.loggedIn
			? `Logged in as ${after.account}`
			: "Login did not complete successfully";
	} catch (error) {
		return signal?.aborted
			? "Login cancelled"
			: `Login did not complete: ${errorMessage(error)}`;
	}
}

function reply(responseText: string): SlashCommandResult {
	return { handled: true, responseText };
}

export async function handleSlashCommand(
	command: string,
	args: string,
	context: SlashCommandContext,
): Promise<SlashCommandResult> {
	const target = args.trim();

	switch (normalizeSlashCommandName(command).toLowerCase()) {
		case "help": {
			const commands = context.availableCommands?.length
				? context.availableCommands
				: BUILTIN_SLASH_COMMANDS;
			return reply(`Supported commands: ${commands.map(formatSlashCommand).join(", ")}`);
		}

		case "version":
			return reply(adapterVersionDetails());

		case "status":
			return reply(await loginStatusText(context.auth));

		case "login":
			return reply(await login(context));

		case "logout": {
			const { stderr } = await context.auth.logout();
			await context.onLoginChanged?.("logout");
			return reply(["Logged out", stderr.trim()].filter(Boolean).join("\n"));
		}

		case "model": {
			let models: CursorModelDescriptor[];
			try {
				models = await context.listModels();
			} catch (error) {
				return reply(
					[
						`Current model: ${context.session.modelId ?? "auto"}`,
						`Unable to list models: ${errorMessage(error)}`,
						"If you are not logged in, run /login.",
					].join("\n"),
				);
			}
			const available = `Available: ${models.map((model) => model.modelId).join(", ")}`;
			if (!target) {
				const current =
					context.session.modelId ??
					models.find((model) => model.current)?.modelId ??
					"auto";
				return reply(`Current model: ${current}\n${available}`);
			}

			if (!isKnownModelId(target, models)) {
				return reply(`Unknown model: ${target}. ${available}`);
			}
			context.session.modelId = resolveModelId(target, models);
			await context.onModelChanged?.(target);
			return reply(`Model set to ${context.session.modelId}`);
		}

		case "mode": {
			const available = `Available: ${ADVERTISED_MODE_IDS.map(modeDisplayName).join(", ")}`;
			if (!target) {
				return reply(
					`Current mode: ${modeDisplayName(context.session.modeId)}\n${available}`,
				);
			}

			// The list shows display names, which are the IDs with upper-case letters.
			const modeId = normalizeModeId(target) ?? normalizeModeId(target.toLowerCase());
			if (!modeId) {
				return reply(`Unknown mode: ${target}. ${available}`);
			}
			await context.onModeChanged?.(modeId);
			context.session.modeId = modeId;
			return reply(`Mode set to ${modeDisplayName(modeId)}`);
		}

		case "summarize":
		case "compact":
			return reply(
				context.onSummarize
					? await context.onSummarize()
					: "Conversation summarization is not available in this session.",
			);

		default:
			return { handled: false };
	}
}
