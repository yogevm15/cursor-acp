import { describe, expect, it } from "vitest";
import type { PromptRequest } from "@agentclientprotocol/sdk/unstable";
import {
	parseLeadingSlashCommand,
	promptToCursorImages,
	promptToCursorText,
	rewriteMcpSlashCommand,
} from "../prompt-conversion.js";

describe("prompt conversion", () => {
	it("preserves mcp slash command spelling", () => {
		expect(rewriteMcpSlashCommand("/mcp:server:name args")).toBe("/mcp:server:name args");
		expect(rewriteMcpSlashCommand("/compact")).toBe("/compact");
	});

	it("converts resources and mentions", () => {
		const request: PromptRequest = {
			sessionId: "s1",
			prompt: [
				{ type: "text", text: "Please inspect" },
				{
					type: "resource_link",
					name: "bar.ts",
					uri: "file:///tmp/foo/bar.ts",
				},
				{
					type: "resource",
					resource: {
						uri: "file:///tmp/foo/baz.ts",
						text: "const x = 1;",
						mimeType: "text/plain",
					},
				},
			],
		};
		const text = promptToCursorText(request);

		expect(text).toContain("Please inspect");
		expect(text).toContain("@bar.ts (file:///tmp/foo/bar.ts)");
		expect(text).toContain("@baz.ts (file:///tmp/foo/baz.ts)");
		expect(text).toContain('<context ref="file:///tmp/foo/baz.ts">');
	});

	it("mentions embedded binary files and passes embedded images on", () => {
		const request: PromptRequest = {
			sessionId: "s1",
			prompt: [
				{ type: "resource", resource: { uri: "file:///a.pdf", blob: "aGk=" } },
				{
					type: "resource",
					resource: { uri: "file:///b.png", blob: "aW1n", mimeType: "image/png" },
				},
			],
		};
		expect(promptToCursorText(request)).toBe(
			"@a.pdf (file:///a.pdf)\n\n@b.png (file:///b.png)",
		);
		expect(promptToCursorImages(request)).toEqual([{ data: "aW1n", mimeType: "image/png" }]);
	});

	it.each([
		["file:///tmp/my%20file.ts", "my file.ts"],
		["file:///tmp/%D1%84.ts", "\u0444.ts"],
		["file:///tmp/100%.ts", "100%.ts"],
		["src/a%20b.ts", "a%20b.ts"],
		["https://example.com/", "https://example.com/"],
	])("names the mention of %s", (uri, name) => {
		const request: PromptRequest = {
			sessionId: "s1",
			prompt: [{ type: "resource_link", name: "file", uri }],
		};
		expect(promptToCursorText(request)).toBe(`@${name} (${uri})`);
	});

	it("parses slash command arguments after newline", () => {
		const parsed = parseLeadingSlashCommand("/commit\nfeat(parser)");
		expect(parsed).toEqual({
			hasSlash: true,
			command: "commit",
			args: "feat(parser)",
			raw: "/commit\nfeat(parser)",
		});
	});

	it("preserves ACP image data when a source URI is present", () => {
		const request: PromptRequest = {
			sessionId: "s1",
			prompt: [
				{ type: "image", data: "aW1hZ2U=", mimeType: "image/png" },
				{
					type: "image",
					data: "c291cmNlIGltYWdl",
					uri: "https://example.com/image.png",
					mimeType: "image/jpeg",
				},
			],
		};

		expect(promptToCursorImages(request)).toEqual([
			{ data: "aW1hZ2U=", mimeType: "image/png" },
			{ data: "c291cmNlIGltYWdl", mimeType: "image/jpeg" },
		]);
	});

	it("supports URL-only images and skips empty image chunks", () => {
		const request: PromptRequest = {
			sessionId: "s1",
			prompt: [
				{
					type: "image",
					data: "",
					uri: "https://example.com/diagram.png",
					mimeType: "image/png",
				},
				{
					type: "image",
					data: "",
					mimeType: "image/png",
				},
			],
		};

		expect(promptToCursorImages(request)).toEqual([{ url: "https://example.com/diagram.png" }]);
	});

	it("parses mcp marker without treating it as an argument", () => {
		const parsed = parseLeadingSlashCommand("/server:name (MCP) extra args");
		expect(parsed).toEqual({
			hasSlash: true,
			command: "server:name",
			args: "extra args",
			raw: "/server:name (MCP) extra args",
		});
	});
});
