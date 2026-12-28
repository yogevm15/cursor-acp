import { promises as fs, type Dirent } from "node:fs";
import os from "node:os";
import path from "node:path";
import { collectFiles, firstHeading, parseFrontmatter, resolveDirent } from "./markdown-files.js";

export type SkillOrigin = "workspace" | "user" | "cursor";

const WORKSPACE_CONFIG_DIR_NAMES = [".cursor", ".agents"];
const SKIPPED_WORKSPACE_DIR_NAMES = new Set(["node_modules"]);
const MAX_WORKSPACE_DIRS_SCANNED = 10_000;

export interface CustomSkill {
	name: string;
	description: string;
	template: string;
	sourcePath: string;
	origin: SkillOrigin;
}

async function readSkill(filePath: string, origin: SkillOrigin): Promise<CustomSkill | null> {
	const raw = await fs.readFile(filePath, "utf8");
	const { metadata, body } = parseFrontmatter(raw);
	const template = body.trim();
	if (!template) {
		return null;
	}

	const heading = firstHeading(body);
	const dirName = path.basename(path.dirname(filePath));
	// A slash command ends at the first space.
	const name = (metadata.name ?? dirName).replace(/\s+/g, "-");
	const description =
		metadata.description ?? (heading !== name ? heading : undefined) ?? `Skill from ${dirName}`;

	return {
		name,
		description,
		template,
		sourcePath: filePath,
		origin,
	};
}

/**
 * Find every `.cursor` and `.agents` directory under `workspace`, breadth-first so
 * shallower directories come first. Hidden directories and `node_modules` are not
 * searched. Symlinks are followed only for `.cursor` and `.agents`. The scan stops after
 * `maxDirs` directories so a huge workspace (such as a home directory) cannot stall
 * session setup.
 */
export async function findWorkspaceConfigDirs(
	workspace: string,
	maxDirs: number = MAX_WORKSPACE_DIRS_SCANNED,
): Promise<string[]> {
	const found: string[] = [];
	let scanned = 0;
	let level = [workspace];
	while (level.length > 0) {
		const next: string[] = [];
		for (const dir of level) {
			if (scanned >= maxDirs) {
				return found;
			}
			scanned += 1;
			let entries: Dirent[];
			try {
				entries = await fs.readdir(dir, { withFileTypes: true });
			} catch {
				continue;
			}
			entries.sort((a, b) => a.name.localeCompare(b.name));

			for (const name of WORKSPACE_CONFIG_DIR_NAMES) {
				const entry = entries.find((candidate) => candidate.name === name);
				if (entry && (await resolveDirent(dir, entry))?.isDirectory()) {
					found.push(path.join(dir, name));
				}
			}
			for (const entry of entries) {
				if (
					entry.isDirectory() &&
					!entry.name.startsWith(".") &&
					!SKIPPED_WORKSPACE_DIR_NAMES.has(entry.name)
				) {
					next.push(path.join(dir, entry.name));
				}
			}
		}
		level = next;
	}
	return found;
}

export async function loadCustomSkills(
	workspace: string,
	homeDirectory: string = os.homedir(),
): Promise<CustomSkill[]> {
	const workspaceConfigDirs = await findWorkspaceConfigDirs(workspace);
	const skillRoots: Array<{ root: string; origin: SkillOrigin }> = [
		...workspaceConfigDirs.map((dir) => ({
			root: path.join(dir, "skills"),
			origin: "workspace" as const,
		})),
		{ root: path.join(homeDirectory, ".agents", "skills"), origin: "user" },
		{ root: path.join(homeDirectory, ".cursor", "skills"), origin: "user" },
		{
			root: path.join(homeDirectory, ".cursor", "skills-cursor"),
			origin: "cursor",
		},
	];

	const byName = new Map<string, CustomSkill>();
	for (const { root, origin } of skillRoots) {
		const files = await collectFiles(root, (name) => name.toLowerCase() === "skill.md");
		for (const file of files) {
			const skill = await readSkill(file, origin).catch(() => null);
			if (skill && !byName.has(skill.name.toLowerCase())) {
				byName.set(skill.name.toLowerCase(), skill);
			}
		}
	}

	return [...byName.values()].sort((a, b) => a.name.localeCompare(b.name));
}

/**
 * The Cursor SDK does not give the model skills that are in a subfolder of the workspace
 * (for example `<workspace>/core/.agents/skills`), so the adapter lists them itself.
 */
export function nestedWorkspaceSkillsPrompt(
	skills: CustomSkill[],
	workspace: string,
): string | undefined {
	const topLevelSkillDirs = WORKSPACE_CONFIG_DIR_NAMES.map(
		(name) => path.join(workspace, name, "skills") + path.sep,
	);
	const nested = skills.filter(
		(skill) =>
			skill.origin === "workspace" &&
			!topLevelSkillDirs.some((dir) => skill.sourcePath.startsWith(dir)),
	);
	if (nested.length === 0) {
		return undefined;
	}
	return [
		"<workspace_skills>",
		"These agent skills are in subfolders of the workspace. When a task matches a skill's description, read its SKILL.md file and follow it.",
		...nested.map(
			(skill) =>
				`- ${skill.name}: ${skill.description.replace(/\s+/g, " ")} (${skill.sourcePath})`,
		),
		"</workspace_skills>",
	].join("\n");
}

export function resolveSkillPrompt(commandName: string, skills: CustomSkill[]): string | null {
	const stripped = commandName.toLowerCase().replace(/^(skill:|skills:|skills\/)/, "");
	const match = skills.find((skill) => skill.name.toLowerCase() === stripped);
	return match?.template ?? null;
}
