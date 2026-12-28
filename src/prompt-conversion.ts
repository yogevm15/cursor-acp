import { PromptRequest } from "@agentclientprotocol/sdk/unstable";
import type { CursorPromptImage } from "./cursor-runner.js";

function lastPathSegment(value: string): string | undefined {
	return value.split("/").findLast((part) => part !== "");
}

function basenameFromUri(uri: string): string {
	if (!URL.canParse(uri)) {
		return lastPathSegment(uri) ?? uri;
	}
	const segment = lastPathSegment(new URL(uri).pathname);
	if (!segment) {
		return uri;
	}
	try {
		return decodeURIComponent(segment);
	} catch {
		return segment;
	}
}

export function rewriteMcpSlashCommand(text: string): string {
	return text;
}

function formatResourceLink(uri: string): string {
	return `@${basenameFromUri(uri)} (${uri})`;
}

export function promptToCursorText(prompt: PromptRequest): string {
	const lines: string[] = [];
	const contexts: string[] = [];

	for (const chunk of prompt.prompt) {
		switch (chunk.type) {
			case "text": {
				lines.push(rewriteMcpSlashCommand(chunk.text));
				break;
			}
			case "resource_link": {
				lines.push(formatResourceLink(chunk.uri));
				break;
			}
			case "resource": {
				lines.push(formatResourceLink(chunk.resource.uri));
				if ("text" in chunk.resource) {
					contexts.push(
						`<context ref="${chunk.resource.uri}">\n${chunk.resource.text}\n</context>`,
					);
				}
				break;
			}
			case "image": {
				if (chunk.uri) {
					lines.push(`[image: ${chunk.uri}]`);
				} else if (chunk.data) {
					lines.push(
						`[image data: ${chunk.mimeType || "application/octet-stream"}, ${chunk.data.length} bytes]`,
					);
				}
				break;
			}
			case "audio": {
				lines.push("[audio omitted]");
				break;
			}
			default:
				break;
		}
	}

	return [...lines, ...contexts].join("\n\n").trim();
}

/** The image chunks and embedded image files of a prompt, for the SDK. */
export function promptToCursorImages(prompt: PromptRequest): CursorPromptImage[] {
	return prompt.prompt.flatMap((chunk): CursorPromptImage[] => {
		if (chunk.type === "resource") {
			const { resource } = chunk;
			return "blob" in resource && resource.blob && resource.mimeType?.startsWith("image/")
				? [{ data: resource.blob, mimeType: resource.mimeType }]
				: [];
		}
		if (chunk.type !== "image") {
			return [];
		}
		if (typeof chunk.data === "string" && chunk.data.length > 0) {
			return [{ data: chunk.data, mimeType: chunk.mimeType }];
		}
		if (
			typeof chunk.uri === "string" &&
			(chunk.uri.startsWith("https://") || chunk.uri.startsWith("http://"))
		) {
			return [{ url: chunk.uri }];
		}
		return [];
	});
}

export type ParsedSlashCommand =
	| {
			hasSlash: false;
			command: null;
			args: string;
			raw: string;
	  }
	| {
			hasSlash: true;
			command: string;
			args: string;
			raw: string;
	  };

export function parseLeadingSlashCommand(text: string): ParsedSlashCommand {
	const trimmed = text.trim();
	if (!trimmed.startsWith("/")) {
		return { hasSlash: false, command: null, args: trimmed, raw: text };
	}

	const withoutSlash = trimmed.slice(1);
	if (withoutSlash.length === 0) {
		return {
			hasSlash: true,
			command: "",
			args: "",
			raw: text,
		};
	}

	const firstWhitespace = withoutSlash.search(/\s/);
	const command = firstWhitespace === -1 ? withoutSlash : withoutSlash.slice(0, firstWhitespace);
	let args = firstWhitespace === -1 ? "" : withoutSlash.slice(firstWhitespace).trim();
	if (args.toUpperCase() === "(MCP)") {
		args = "";
	} else if (args.toUpperCase().startsWith("(MCP) ")) {
		args = args.slice("(MCP)".length).trim();
	}

	return {
		hasSlash: true,
		command,
		args,
		raw: text,
	};
}
