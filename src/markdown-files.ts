import { promises as fs, type Dirent, type Stats } from "node:fs";
import path from "node:path";

/** What a directory entry is, or what it points to when it is a symlink. */
export async function resolveDirent(
	dir: string,
	entry: Dirent,
): Promise<Dirent | Stats | undefined> {
	return entry.isSymbolicLink()
		? await fs.stat(path.join(dir, entry.name)).catch(() => undefined)
		: entry;
}

const SKIPPED_DIR_NAMES = new Set(["node_modules", ".git"]);
/** A symlink can lead into a large repository, so the search has a limit. */
const MAX_DIRS_SCANNED = 2_000;

/**
 * Finds the files under `root` whose name matches. Files nearer to `root` come first, then
 * the order is by name. Symlinks are followed. Missing and unreadable directories are
 * skipped, so one bad path does not hide the rest.
 */
export async function collectFiles(
	root: string,
	matches: (fileName: string) => boolean,
): Promise<string[]> {
	const files: string[] = [];
	const queue: Array<{ dir: string; ancestors: readonly string[] }> = [
		{ dir: root, ancestors: [] },
	];
	for (let index = 0; index < queue.length && index < MAX_DIRS_SCANNED; index += 1) {
		const { dir, ancestors } = queue[index]!;
		let realDir: string;
		let entries: Dirent[];
		try {
			realDir = await fs.realpath(dir);
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			continue;
		}
		// A link to a parent directory would never end.
		if (ancestors.includes(realDir)) {
			continue;
		}

		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const fullPath = path.join(dir, entry.name);
			const target = await resolveDirent(dir, entry);
			if (target?.isDirectory() && !SKIPPED_DIR_NAMES.has(entry.name)) {
				queue.push({ dir: fullPath, ancestors: [...ancestors, realDir] });
			} else if (target?.isFile() && matches(entry.name)) {
				files.push(fullPath);
			}
		}
	}
	return files;
}

export function firstHeading(markdown: string): string | undefined {
	return markdown.match(/^\s*#\s+(.+)$/m)?.[1]?.trim() || undefined;
}

/** Decodes a value that is quoted as a whole; other values stay as they are. */
function unquote(value: string): string {
	const double = value.match(/^"((?:[^"\\]|\\.)*)"$/);
	if (double) {
		return double[1]!.replace(/\\(["\\])/g, "$1").trim();
	}
	const single = value.match(/^'((?:[^']|'')*)'$/);
	return single ? single[1]!.replace(/''/g, "'").trim() : value;
}

/**
 * Reads the top-level text values of YAML frontmatter: plain and quoted values, also when
 * they continue on indented lines, and block scalars (`key: >-` or `key: |`). Nested
 * mappings, lists, and empty values are left out.
 */
export function parseFrontmatter(markdown: string): {
	metadata: Record<string, string>;
	body: string;
} {
	const lines = markdown.split(/\r?\n/);
	const end = lines.findIndex((line, index) => index > 0 && line.trim() === "---");
	if (lines[0]?.trim() !== "---" || end === -1) {
		return { metadata: {}, body: markdown };
	}

	const metadata: Record<string, string> = {};
	const frontmatter = lines.slice(1, end);
	for (let i = 0; i < frontmatter.length; i += 1) {
		const line = frontmatter[i]!;
		const delimiter = line.indexOf(":");
		if (delimiter <= 0 || /^\s/.test(line)) {
			continue;
		}

		const continuation: string[] = [];
		while (/^(\s|$)/.test(frontmatter[i + 1] ?? "end")) {
			i += 1;
			continuation.push(frontmatter[i]!.trim());
		}

		const inlineValue = line.slice(delimiter + 1).trim();
		let value: string;
		if (/^[>|][+-]?$/.test(inlineValue)) {
			value = continuation.join(inlineValue.startsWith(">") ? " " : "\n").trim();
		} else {
			const parts = [inlineValue, ...continuation].filter(Boolean);
			const isNested = !inlineValue && /^(-\s|[^"'][^:]*:(\s|$))/.test(parts[0] ?? "");
			value = isNested ? "" : unquote(parts.join(" "));
		}

		if (value) {
			metadata[line.slice(0, delimiter).trim().toLowerCase()] = value;
		}
	}

	return { metadata, body: lines.slice(end + 1).join("\n") };
}
