import { describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	mergeAvailableSlashCommands,
	handleSlashCommand,
	isBuiltInSlashCommand,
	loadCustomSlashCommands,
	normalizeSlashCommandName,
	parseModelListOutput,
	resolveCustomSlashCommandPrompt,
	resolveSkillSlashCommandPrompt,
} from "../slash-commands.js";
import { parseLeadingSlashCommand } from "../prompt-conversion.js";

const mockAuth = {
	async status() {
		return { loggedIn: true as const, account: "user@example.com", raw: "" };
	},
	async login() {
		return { code: 0, stdout: "", stderr: "" };
	},
	async logout() {
		return { code: 0, stdout: "", stderr: "" };
	},
	async ensureLoggedIn() {
		return { loggedIn: true as const, account: "user@example.com", raw: "" };
	},
};

function customCommand(name: string, template: string) {
	return { name, description: `Custom ${name}`, template, sourcePath: `/tmp/${name}.md` };
}

async function withTempRoot(run: (root: string) => Promise<void>): Promise<void> {
	const root = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-test-"));
	try {
		await run(root);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}

describe("slash commands", () => {
	it("knows which commands the adapter answers itself", () => {
		expect(isBuiltInSlashCommand("model")).toBe(true);
		expect(isBuiltInSlashCommand("/Mode")).toBe(true);
		expect(isBuiltInSlashCommand("review")).toBe(false);
		expect(isBuiltInSlashCommand("worktree")).toBe(false);
	});

	it("adds the arguments of a skill command after the skill", () => {
		const skills = [
			{
				name: "deploy",
				description: "Deploy",
				template: "Deploy the service.",
				sourcePath: "/skills/deploy/SKILL.md",
				origin: "user" as const,
			},
		];

		expect(resolveSkillSlashCommandPrompt("deploy", "  to staging ", skills)).toBe(
			"Deploy the service.\n\nto staging",
		);
		expect(resolveSkillSlashCommandPrompt("skill:deploy", "", skills)).toBe(
			"Deploy the service.",
		);
		expect(resolveSkillSlashCommandPrompt("missing", "x", skills)).toBeNull();
	});

	it("parses model output", () => {
		const parsed = parseModelListOutput(
			`Available models\nauto - Auto\ngpt-5.2 - GPT-5.2 (current)`,
		);
		expect(parsed).toEqual([
			{ modelId: "auto", name: "Auto", current: false },
			{ modelId: "gpt-5.2", name: "GPT-5.2", current: true },
		]);
	});

	it("handles /version with the build and start time", async () => {
		const result = await handleSlashCommand("version", "", {
			session: { modelId: "auto", modeId: "default" as const },
			auth: mockAuth,
			listModels: async () => [],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toMatch(/^@raphael\/cursor-acp \d+\.\d+\.\d+\nBuilt: \d{4}-/);
		expect(result.responseText).toContain(`Process: ${process.pid}`);
		expect(
			mergeAvailableSlashCommands().find((command) => command.name === "version")
				?.description,
		).toMatch(/\(\d+\.\d+\.\d+\+\d{14}\)$/);
	});

	it("handles /model set", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("model", "gpt-5.2", {
			session,
			auth: mockAuth,
			listModels: async () => [
				{ modelId: "auto", name: "Auto" },
				{ modelId: "gpt-5.2", name: "GPT-5.2" },
			],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("Model set to gpt-5.2");
		expect(session.modelId).toBe("gpt-5.2");
	});

	it("handles /model set for fast variants", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("model", "gpt-5.2-fast", {
			session,
			auth: mockAuth,
			listModels: async () => [
				{ modelId: "auto", name: "Auto" },
				{ modelId: "auto-fast", name: "Auto (Fast)" },
				{ modelId: "gpt-5.2", name: "GPT-5.2" },
				{ modelId: "gpt-5.2-fast", name: "GPT-5.2 (Fast)" },
			],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("Model set to gpt-5.2-fast");
		expect(session.modelId).toBe("gpt-5.2-fast");
	});

	it("handles legacy /model fast syntax", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("model", "composer-2[fast=true]", {
			session,
			auth: mockAuth,
			listModels: async () => [
				{ modelId: "composer-2", name: "Composer 2" },
				{ modelId: "composer-2-fast", name: "Composer 2 Fast" },
			],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("Model set to composer-2-fast");
		expect(session.modelId).toBe("composer-2-fast");
	});

	it("handles /mode set", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("mode", "yolo", {
			session,
			auth: mockAuth,
			listModels: async () => [],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("Mode set to Yolo");
		expect(session.modeId).toBe("yolo");
	});

	it("handles /mode set for auto-review", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("mode", "auto-review", {
			session,
			auth: mockAuth,
			listModels: async () => [],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("Mode set to Auto-review");
		expect(session.modeId).toBe("auto-review");
	});

	it("accepts autoReview as an alias for auto-review", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("mode", "autoReview", {
			session,
			auth: mockAuth,
			listModels: async () => [],
		});

		expect(result.handled).toBe(true);
		expect(session.modeId).toBe("auto-review");
	});

	it("rejects legacy yolo alias names for /mode", async () => {
		const session = { modelId: "auto", modeId: "default" as const };
		const result = await handleSlashCommand("mode", "bypassPermissions", {
			session,
			auth: mockAuth,
			listModels: async () => [],
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("Unknown mode");
		expect(session.modeId).toBe("default");
	});

	it("loads custom slash commands from workspace and home", async () => {
		const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-test-"));
		const workspace = path.join(tempRoot, "workspace");
		const home = path.join(tempRoot, "home");

		await mkdir(path.join(workspace, ".cursor", "commands"), {
			recursive: true,
		});
		await mkdir(path.join(home, ".cursor", "commands"), { recursive: true });

		await writeFile(
			path.join(workspace, ".cursor", "commands", "commit.md"),
			[
				"---",
				"description: Create a git commit message",
				"argument-hint: <scope>",
				"---",
				"Write a conventional commit message.",
				"Scope: $ARGUMENTS",
			].join("\n"),
			"utf8",
		);

		await writeFile(
			path.join(home, ".cursor", "commands", "review.md"),
			"Review the recent changes carefully.",
			"utf8",
		);

		await writeFile(
			path.join(home, ".cursor", "commands", "commit.md"),
			"This should be ignored because workspace takes precedence.",
			"utf8",
		);

		try {
			const commands = await loadCustomSlashCommands(workspace, home);
			expect(commands.map((c) => c.name)).toEqual(["commit", "review"]);
			expect(commands[0]?.description).toContain("commit message");
			expect(commands[0]?.argumentHint).toBe("<scope>");
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("expands custom slash command template placeholders", () => {
		const prompt = resolveCustomSlashCommandPrompt(
			"commit",
			'feat(parser) "improve tokenizer"',
			[
				{
					name: "commit",
					description: "Generate commit message",
					argumentHint: "<scope> <subject>",
					template:
						"Write a commit.\nScope: $1\nSubject: $2\nRaw: $ARGUMENTS\nPrice: $$20",
					sourcePath: "/tmp/commit.md",
				},
			],
		);

		expect(prompt).toContain("Scope: feat(parser)");
		expect(prompt).toContain("Subject: improve tokenizer");
		expect(prompt).toContain('Raw: feat(parser) "improve tokenizer"');
		expect(prompt).toContain("Price: $20");
	});

	it("lists merged command metadata in /help output", async () => {
		const result = await handleSlashCommand("help", "", {
			session: { modelId: "auto", modeId: "default" },
			auth: mockAuth,
			listModels: async () => [],
			availableCommands: mergeAvailableSlashCommands([
				{
					name: "commit",
					description: "commit helper",
					argumentHint: "<scope>",
					template: "",
					sourcePath: "/tmp/commit.md",
				},
			]),
		});

		expect(result.handled).toBe(true);
		expect(result.responseText).toContain("/model <model-id>");
		expect(result.responseText).toContain("/commit <scope>");
		expect(result.responseText).toContain("/help");
	});

	it("normalizes equivalent slash command spellings", () => {
		expect(normalizeSlashCommandName("mode")).toBe("mode");
		expect(normalizeSlashCommandName("/mode")).toBe("mode");
		expect(normalizeSlashCommandName("mcp:github:issue")).toBe("github:issue");
		expect(normalizeSlashCommandName("/github:issue (MCP)")).toBe("github:issue");
	});

	it.each([
		["Do: $ARGUMENTS", "price is $5 not $6", "Do: price is $5 not $6"],
		["Do: $ARGUMENTS", "regex $& and $$ and $'", "Do: regex $& and $$ and $'"],
		["A $1 B $2", "'use $2' x", "A use $2 B x"],
		["A $1 B $2", "only", "A only B"],
		["cost $$1", "hello", "cost $1\n\nhello"],
		["Plain\n", "", "Plain"],
	])("expands %j with the arguments %j", (template, args, expected) => {
		expect(resolveCustomSlashCommandPrompt("c", args, [customCommand("c", template)])).toBe(
			expected,
		);
	});

	it.each([
		["Auto-review", "auto-review"],
		["Yolo", "yolo"],
		["Ask", "ask"],
		["Plan", "plan"],
	])("accepts the display name %s for /mode", async (name, modeId) => {
		const session = { modeId: "default" as const };
		await handleSlashCommand("mode", name, {
			session,
			auth: mockAuth,
			listModels: async () => [],
		});
		expect(session.modeId).toBe(modeId);
	});

	it("does not advertise custom commands and skills that a built-in command hides", () => {
		const skill = {
			name: "Status",
			description: "Project status",
			template: "Report the status.",
			sourcePath: "/skills/status/SKILL.md",
			origin: "user" as const,
		};
		const commands = mergeAvailableSlashCommands([customCommand("version", "Bump")], [skill]);

		expect(commands.filter((command) => command.name === "version")).toMatchObject([
			{ description: expect.stringContaining("adapter version") },
		]);
		expect(commands.map((command) => command.name)).toContain("status");
		expect(commands.map((command) => command.name)).toContain("skill:Status");
		expect(resolveSkillSlashCommandPrompt("skill:Status", "", [skill])).toBe(
			"Report the status.",
		);
	});

	it("keeps all of a model name that has separators", () => {
		expect(
			parseModelListOutput("gpt - GPT - Fast (current)\nSome prose - not a model"),
		).toEqual([{ modelId: "gpt", name: "GPT - Fast", current: true }]);
	});

	it("loads the readable commands next to a bad path", async () => {
		await withTempRoot(async (root) => {
			const commandDir = path.join(root, "workspace", ".cursor", "commands");
			await mkdir(commandDir, { recursive: true });
			await mkdir(path.join(root, "workspace", ".agents"));
			await writeFile(path.join(root, "workspace", ".agents", "commands"), "a plain file");
			await writeFile(
				path.join(root, "linked.md"),
				'---\ndescription: "Quoted"\nargument-hint: "[env]"\n---\nRun it.',
			);
			await symlink(path.join(root, "linked.md"), path.join(commandDir, "my cmd.md"));
			await symlink(path.join(root, "missing.md"), path.join(commandDir, "dangling.md"));
			await writeFile(
				path.join(commandDir, "empty.md"),
				'---\ndescription: ""\n---\n# Heading\nBody',
			);

			const commands = await loadCustomSlashCommands(
				path.join(root, "workspace"),
				path.join(root, "home"),
			);

			expect(commands).toMatchObject([
				{ name: "empty", description: "Heading", argumentHint: undefined },
				{ name: "my-cmd", description: "Quoted", argumentHint: "[env]" },
			]);
			const parsed = parseLeadingSlashCommand(`/${commands[1]?.name} now`);
			expect(resolveCustomSlashCommandPrompt(parsed.command!, parsed.args, commands)).toBe(
				"Run it.\n\nnow",
			);
		});
	});

	describe("login commands", () => {
		const loggedOut = async () => ({ loggedIn: false as const, raw: "Not logged in" });
		const run = async (
			command: string,
			auth: Partial<typeof mockAuth> | object,
			signal?: AbortSignal,
		) => {
			const onLoginChanged = vi.fn();
			const { responseText } = await handleSlashCommand(command, "", {
				session: { modeId: "default" },
				auth: { ...mockAuth, ...auth },
				listModels: async () => [],
				signal,
				onLoginChanged,
			});
			return { responseText, onLoginChanged };
		};

		it("shows the warning of a logout", async () => {
			const warning = "CURSOR_API_KEY remains active";
			const { responseText } = await run("logout", {
				logout: async () => ({ code: 0, stdout: "", stderr: `${warning}\n` }),
			});
			expect(responseText).toBe(`Logged out\n${warning}`);
			expect((await run("logout", {})).responseText).toBe("Logged out");
		});

		it("answers with the reason when the login check fails", async () => {
			const status = async () => {
				throw new Error("fetch failed");
			};
			expect((await run("status", { status })).responseText).toBe(
				"Unable to check the login status: fetch failed",
			);
			const { responseText, onLoginChanged } = await run("login", { status });
			expect(responseText).toBe("Login did not complete: fetch failed");
			expect(onLoginChanged).not.toHaveBeenCalled();
		});

		it("starts no login when Cursor rejects the key of the environment", async () => {
			const status = async () => ({
				loggedIn: false as const,
				raw: "Invalid key",
				rejectedKey: "GROK_BUILD_API_KEY",
			});
			const login = vi.fn(mockAuth.login);

			const { responseText } = await run("login", { status, login });

			expect(responseText).toContain("Cursor rejected the key from GROK_BUILD_API_KEY");
			expect(login).not.toHaveBeenCalled();
			expect((await run("status", { status })).responseText).toBe(
				"Not logged in: Cursor rejected the key from GROK_BUILD_API_KEY",
			);
		});

		it("passes the signal to the login and reports a cancel", async () => {
			const controller = new AbortController();
			const login = vi.fn(async ({ signal }: { signal: AbortSignal }) => {
				controller.abort();
				signal.throwIfAborted();
			});
			const { responseText } = await run(
				"login",
				{ status: loggedOut, login },
				controller.signal,
			);
			expect(login).toHaveBeenCalledWith({ signal: controller.signal });
			expect(responseText).toBe("Login cancelled");
		});

		it("logs in again when Cursor rejects the stored login", async () => {
			let rejected = true;
			const { responseText, onLoginChanged } = await run("login", {
				status: async (options?: { verify?: boolean }) =>
					options?.verify && rejected
						? await loggedOut()
						: { loggedIn: true, account: "u@e", raw: "" },
				login: async () => {
					rejected = false;
				},
			});
			expect(responseText).toBe("Logged in as u@e");
			expect(onLoginChanged).toHaveBeenCalledOnce();
		});

		it("logs in without options when there is no signal", async () => {
			const login = vi.fn(mockAuth.login);
			const { responseText, onLoginChanged } = await run("login", {
				status: loggedOut,
				login,
			});
			expect(login).toHaveBeenCalledWith();
			expect(onLoginChanged).toHaveBeenCalledOnce();
			expect(responseText).toBe("Login did not complete successfully");
		});
	});
});
