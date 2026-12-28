import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
	findWorkspaceConfigDirs,
	loadCustomSkills,
	nestedWorkspaceSkillsPrompt,
} from "../skills.js";
import { parseFrontmatter } from "../markdown-files.js";
import { parseLeadingSlashCommand } from "../prompt-conversion.js";
import { resolveSkillSlashCommandPrompt } from "../slash-commands.js";

async function writeSkill(dir: string, name: string, description: string): Promise<void> {
	await mkdir(dir, { recursive: true });
	await writeFile(
		path.join(dir, "SKILL.md"),
		["---", `name: ${name}`, `description: ${description}`, "---", `${name} body`].join("\n"),
		"utf8",
	);
}

describe("skills", () => {
	it("loads skills from nested .cursor and .agents directories in the workspace", async () => {
		const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-skill-"));
		const workspace = path.join(tempRoot, "workspace");
		const home = path.join(tempRoot, "home");

		await writeSkill(path.join(workspace, ".cursor", "skills", "shared"), "shared", "Root");
		await writeSkill(
			path.join(workspace, "packages", "api", ".cursor", "skills", "shared"),
			"shared",
			"Nested",
		);
		await writeSkill(
			path.join(workspace, "packages", "api", ".agents", "skills", "api-skill"),
			"api-skill",
			"API skill",
		);
		await writeSkill(
			path.join(workspace, "packages", "web", "src", ".cursor", "skills", "web-skill"),
			"web-skill",
			"Web skill",
		);
		await writeSkill(
			path.join(workspace, "node_modules", "dep", ".cursor", "skills", "dep-skill"),
			"dep-skill",
			"Dependency skill",
		);
		await writeSkill(
			path.join(workspace, ".git", "nested", ".cursor", "skills", "hidden-skill"),
			"hidden-skill",
			"Hidden skill",
		);

		try {
			const skills = await loadCustomSkills(workspace, home);
			expect(skills.map((skill) => skill.name)).toEqual(["api-skill", "shared", "web-skill"]);
			expect(skills.every((skill) => skill.origin === "workspace")).toBe(true);
			expect(skills.find((skill) => skill.name === "shared")?.description).toBe("Root");
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("reads folded and literal block scalars in frontmatter", () => {
		const { metadata, body } = parseFrontmatter(
			[
				"---",
				"name: bump",
				"description: >-",
				"  Bump the patch version",
				"  and add a CHANGELOG line.",
				"notes: |",
				"  first",
				"  second",
				"metadata:",
				"  surfaces: ide",
				"---",
				"Body",
			].join("\n"),
		);
		expect(metadata).toEqual({
			name: "bump",
			description: "Bump the patch version and add a CHANGELOG line.",
			notes: "first\nsecond",
		});
		expect(body).toBe("Body");
	});

	it("joins wrapped values and decodes quoted ones", () => {
		const { metadata } = parseFrontmatter(
			[
				"---",
				"description:",
				"  Use this when",
				"  x",
				"other: foo",
				"  bar",
				"single: 'It''s good'",
				'double: "a \\"b\\" and',
				'  c:\\\\d"',
				'lenient: "<a>" "<b>"',
				'empty: ""',
				"block: |",
				'  "kept"',
				"list:",
				"  - a",
				"mapping:",
				"",
				"  key: value",
				"last: 1",
				"---",
			].join("\n"),
		);
		expect(metadata).toEqual({
			description: "Use this when x",
			other: "foo bar",
			single: "It's good",
			double: 'a "b" and c:\\d',
			lenient: '"<a>" "<b>"',
			block: '"kept"',
			last: "1",
		});
	});

	it("lists only workspace skills in subfolders for the model", () => {
		const workspace = path.join(path.sep, "repos");
		const skill = (name: string, sourcePath: string, origin: "workspace" | "user") => ({
			name,
			description: `${name}\ndescription`,
			template: "body",
			sourcePath,
			origin,
		});

		const prompt = nestedWorkspaceSkillsPrompt(
			[
				skill(
					"top",
					path.join(workspace, ".cursor", "skills", "top", "SKILL.md"),
					"workspace",
				),
				skill(
					"top-agents",
					path.join(workspace, ".agents", "skills", "a", "SKILL.md"),
					"workspace",
				),
				skill(
					"core-bazel",
					path.join(workspace, "core", ".agents", "skills", "core-bazel", "SKILL.md"),
					"workspace",
				),
				skill(
					"user",
					path.join(path.sep, "home", ".agents", "skills", "u", "SKILL.md"),
					"user",
				),
			],
			workspace,
		);

		expect(prompt).toBe(
			[
				"<workspace_skills>",
				"These agent skills are in subfolders of the workspace. When a task matches a skill's description, read its SKILL.md file and follow it.",
				`- core-bazel: core-bazel description (${path.join(workspace, "core", ".agents", "skills", "core-bazel", "SKILL.md")})`,
				"</workspace_skills>",
			].join("\n"),
		);
		expect(nestedWorkspaceSkillsPrompt([], workspace)).toBeUndefined();
	});

	it("lists workspace config directories breadth-first and stops at the scan limit", async () => {
		const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-skill-"));
		await mkdir(path.join(tempRoot, "a", "b", ".cursor"), { recursive: true });
		await mkdir(path.join(tempRoot, "z", ".agents"), { recursive: true });
		await mkdir(path.join(tempRoot, ".agents"), { recursive: true });
		await mkdir(path.join(tempRoot, ".cursor"), { recursive: true });

		try {
			expect(await findWorkspaceConfigDirs(tempRoot)).toEqual([
				path.join(tempRoot, ".cursor"),
				path.join(tempRoot, ".agents"),
				path.join(tempRoot, "z", ".agents"),
				path.join(tempRoot, "a", "b", ".cursor"),
			]);
			expect(await findWorkspaceConfigDirs(tempRoot, 1)).toEqual([
				path.join(tempRoot, ".cursor"),
				path.join(tempRoot, ".agents"),
			]);
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	it("loads skills from workspace, user, and cursor roots", async () => {
		const tempRoot = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-skill-"));
		const workspace = path.join(tempRoot, "workspace");
		const home = path.join(tempRoot, "home");

		const workspaceSkill = path.join(workspace, ".cursor", "skills", "workspace-skill");
		const userSkill = path.join(home, ".agents", "skills", "user-skill");
		const cursorSkill = path.join(home, ".cursor", "skills-cursor", "cursor-skill");

		await mkdir(workspaceSkill, { recursive: true });
		await mkdir(userSkill, { recursive: true });
		await mkdir(cursorSkill, { recursive: true });

		await writeFile(
			path.join(workspaceSkill, "SKILL.md"),
			[
				"---",
				"name: workspace-skill",
				"description: Workspace skill",
				"---",
				"Workspace skill body",
			].join("\n"),
			"utf8",
		);

		await writeFile(
			path.join(userSkill, "SKILL.md"),
			["---", "name: user-skill", "description: User skill", "---", "User skill body"].join(
				"\n",
			),
			"utf8",
		);

		await writeFile(
			path.join(cursorSkill, "SKILL.md"),
			[
				"---",
				"name: cursor-skill",
				"description: Cursor skill",
				"---",
				"Cursor skill body",
			].join("\n"),
			"utf8",
		);

		try {
			const skills = await loadCustomSkills(workspace, home);
			const names = skills.map((skill) => skill.name);
			expect(names).toEqual(["cursor-skill", "user-skill", "workspace-skill"]);

			const cursor = skills.find((skill) => skill.name === "cursor-skill");
			const user = skills.find((skill) => skill.name === "user-skill");
			const workspaceSkillLoaded = skills.find((skill) => skill.name === "workspace-skill");

			expect(cursor?.origin).toBe("cursor");
			expect(user?.origin).toBe("user");
			expect(workspaceSkillLoaded?.origin).toBe("workspace");
		} finally {
			await rm(tempRoot, { recursive: true, force: true });
		}
	});

	describe("with links and bad paths", () => {
		let root: string;
		let workspace: string;
		const loadNames = async () =>
			(await loadCustomSkills(workspace, path.join(root, "home"))).map((skill) => skill.name);

		beforeEach(async () => {
			root = await mkdtemp(path.join(os.tmpdir(), "cursor-acp-skill-"));
			workspace = path.join(root, "workspace");
			await mkdir(workspace);
		});

		afterEach(async () => {
			await rm(root, { recursive: true, force: true });
		});

		it("loads the other skills when a skills path is a plain file", async () => {
			await writeSkill(path.join(workspace, ".cursor", "skills", "a"), "a", "A");
			await mkdir(path.join(workspace, "pkg", ".agents"), { recursive: true });
			await writeFile(path.join(workspace, "pkg", ".agents", "skills"), "a plain file");

			expect(await loadNames()).toEqual(["a"]);
		});

		it("follows symlinks to skills and config directories without looping", async () => {
			const shared = path.join(root, "shared");
			await writeSkill(path.join(shared, "skills", "a"), "a", "A");
			await writeSkill(path.join(root, "b"), "b", "B");
			await writeSkill(path.join(root, "outside", ".cursor", "skills", "c"), "c", "C");
			await symlink(path.join(root, "b"), path.join(shared, "skills", "b"));
			await symlink(path.join(shared, "skills"), path.join(shared, "skills", "loop"));
			await symlink(path.join(root, "missing"), path.join(shared, "skills", "dangling"));
			await symlink(shared, path.join(workspace, ".cursor"));
			await symlink(path.join(root, "missing"), path.join(workspace, ".agents"));
			await symlink(path.join(root, "outside"), path.join(workspace, "outside"));

			expect(await findWorkspaceConfigDirs(workspace)).toEqual([
				path.join(workspace, ".cursor"),
			]);
			expect(await loadNames()).toEqual(["a", "b"]);
		});

		it("does not search the dependencies of a linked repository", async () => {
			const repository = path.join(root, "repository");
			await writeSkill(repository, "lint", "Lint");
			await writeSkill(path.join(repository, "node_modules", "x"), "x", "X");
			await mkdir(path.join(workspace, ".cursor", "skills"), { recursive: true });
			await symlink(repository, path.join(workspace, ".cursor", "skills", "lint"));

			expect(await loadNames()).toEqual(["lint"]);
		});

		it("gives every skill a name that a slash command can call", async () => {
			const skillsDir = path.join(workspace, ".cursor", "skills");
			await mkdir(path.join(skillsDir, "deploy"), { recursive: true });
			await writeFile(
				path.join(skillsDir, "deploy", "SKILL.md"),
				"# Deploy To Prod\n\nDeploy it.",
			);
			await writeSkill(path.join(skillsDir, "review"), "Review The Code", "Review");

			const skills = await loadCustomSkills(workspace, path.join(root, "home"));

			expect(skills).toMatchObject([
				{ name: "deploy", description: "Deploy To Prod" },
				{ name: "Review-The-Code", description: "Review" },
			]);
			for (const skill of skills) {
				const { command, args } = parseLeadingSlashCommand(`/${skill.name} now`);
				expect(resolveSkillSlashCommandPrompt(command!, args, skills)).toBe(
					`${skill.template}\n\nnow`,
				);
			}
		});
	});
});
