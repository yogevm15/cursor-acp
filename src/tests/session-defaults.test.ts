import { describe, expect, it } from "vitest";
import { normalizeIncomingAgentRequestParams } from "../acp-wire-compat.js";
import { extractSessionDefaults } from "../session-defaults.js";

describe("extractSessionDefaults", () => {
	it("prefers the request, then _meta, then cursor, then _meta.cursor", () => {
		const sources = {
			default_model: "request",
			cursor: { modelId: "cursor" },
			_meta: { modelId: "meta", cursor: { modelId: "meta-cursor" } },
		};
		const { default_model: _request, ...withoutRequest } = sources;
		const { _meta, ...onlyCursor } = withoutRequest;

		expect(extractSessionDefaults(sources).modelId).toBe("request");
		expect(extractSessionDefaults(withoutRequest).modelId).toBe("meta");
		expect(extractSessionDefaults(onlyCursor).modelId).toBe("cursor");
		expect(extractSessionDefaults({ _meta: { cursor: _meta.cursor } }).modelId).toBe(
			"meta-cursor",
		);
	});

	it("prefers direct keys over default config options, and the first source", () => {
		expect(
			extractSessionDefaults(
				{ default_config_options: { thinking: "low", context: "1m" } },
				{ thinking: "high", fast: true },
			),
		).toEqual({
			modeId: undefined,
			modelId: undefined,
			thinkingLevel: "low",
			fastValue: "true",
			contextValue: "1m",
		});
		expect(
			extractSessionDefaults({
				defaultConfigOptions: { thinking: "low" },
				default_thinking: "high",
			}).thinkingLevel,
		).toBe("high");
	});

	it("skips values and containers of the wrong type", () => {
		const defaults = extractSessionDefaults(null, "text", {
			_meta: null,
			cursor: "text",
			defaultConfigOptions: "text",
			mode: "unknown",
			default_mode: " plan ",
			model: { id: "x" },
			fast: 1,
			thinking: " ",
		});

		expect(defaults).toEqual({ modeId: "plan" });
	});

	it("finds the defaults that the wire layer moved into _meta", () => {
		const params = normalizeIncomingAgentRequestParams("session/new", {
			cwd: "/tmp/project",
			default_context: "1m",
			default_config_options: { fast: true },
			cursor: { thinking: "high" },
		});

		expect(extractSessionDefaults({ _meta: params._meta })).toMatchObject({
			contextValue: "1m",
			fastValue: "true",
			thinkingLevel: "high",
		});
	});
});
