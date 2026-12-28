import { describe, expect, it } from "vitest";
import {
	applyModelParameter,
	buildSdkModelSelection,
	contextWindowTokens,
	findParameterModelInCatalog,
	getModelParameter,
	isKnownModelId,
	mergeModelCatalogs,
	modelParameterOptionName,
	modelParametersFromId,
	modelRequiresMaxMode,
	normalizeModelId,
	parameterValueRequiresMaxMode,
	resolveModelId,
	resolveModelParameterValue,
	withCliModelParameters,
	withMaxModeLabel,
} from "../model-id.js";
import type { CursorModelDescriptor } from "../model-types.js";

describe("model id normalization", () => {
	it("keeps current model ids unchanged", () => {
		expect(normalizeModelId("composer-2-fast")).toBe("composer-2-fast");
		expect(normalizeModelId("gpt-5.4-medium")).toBe("gpt-5.4-medium");
	});

	it("maps default model aliases to auto", () => {
		expect(normalizeModelId("default")).toBe("auto");
		expect(normalizeModelId("default[]")).toBe("auto");
		expect(normalizeModelId("default[fast=true]")).toBe("auto");
	});

	it("converts legacy fast syntax to Cursor CLI model ids", () => {
		expect(normalizeModelId("composer-2[fast=true]")).toBe("composer-2-fast");
		expect(normalizeModelId("composer-2-fast[fast=false]")).toBe("composer-2");
	});

	it("resolves legacy model ids against the listed models", () => {
		expect(
			resolveModelId("composer-2[fast=true]", [
				{ modelId: "composer-2", name: "Composer 2" },
				{ modelId: "composer-2-fast", name: "Composer 2 Fast" },
			]),
		).toBe("composer-2-fast");
	});

	it("resolves default aliases against listed models", () => {
		expect(
			resolveModelId("default[]", [
				{ modelId: "auto", name: "Auto" },
				{ modelId: "gpt-5.4-medium", name: "GPT-5.4" },
			]),
		).toBe("auto");
	});

	it("infers fast and thinking parameters from Cursor CLI model variants", () => {
		const models = withCliModelParameters([
			{ modelId: "gpt-5.5-none", name: "GPT-5.5 None" },
			{ modelId: "gpt-5.5-medium", name: "GPT-5.5" },
			{ modelId: "gpt-5.5-medium-fast", name: "GPT-5.5 Fast" },
			{ modelId: "gpt-5.5-high", name: "GPT-5.5 High" },
			{ modelId: "gpt-5.5-high-fast", name: "GPT-5.5 High Fast" },
		]);

		const medium = models.find((model) => model.modelId === "gpt-5.5-medium");
		expect(medium?.parameters?.map((parameter) => parameter.id)).toEqual(["fast", "thinking"]);
		expect(
			medium?.parameters?.find((parameter) => parameter.id === "thinking")?.values,
		).toEqual([
			{ value: "none", displayName: "None" },
			{ value: "medium", displayName: "Medium" },
			{ value: "high", displayName: "High" },
		]);
	});

	it("maps fast and thinking parameter values back to concrete CLI model ids", () => {
		const models = withCliModelParameters([
			{ modelId: "gpt-5.5-medium", name: "GPT-5.5" },
			{ modelId: "gpt-5.5-medium-fast", name: "GPT-5.5 Fast" },
			{ modelId: "gpt-5.5-high", name: "GPT-5.5 High" },
			{ modelId: "gpt-5.5-high-fast", name: "GPT-5.5 High Fast" },
		]);

		expect(applyModelParameter("fast", models, "gpt-5.5-medium", "true")).toBe(
			"gpt-5.5-medium-fast",
		);
		expect(applyModelParameter("thinking", models, "gpt-5.5-medium-fast", "high")).toBe(
			"gpt-5.5-high-fast",
		);
	});

	it("supports legacy bracket syntax with thinking and fast values", () => {
		expect(
			resolveModelId("gpt-5.5[thinking=high,fast=true]", [
				{ modelId: "gpt-5.5-medium", name: "GPT-5.5" },
				{ modelId: "gpt-5.5-medium-fast", name: "GPT-5.5 Fast" },
				{ modelId: "gpt-5.5-high", name: "GPT-5.5 High" },
				{ modelId: "gpt-5.5-high-fast", name: "GPT-5.5 High Fast" },
			]),
		).toBe("gpt-5.5-high-fast");
	});

	it("infers fast config when only the base model variant is listed", () => {
		const catalog = withCliModelParameters([{ modelId: "composer-2.5", name: "Composer 2.5" }]);

		expect(getModelParameter("fast", catalog, "composer-2.5-fast")).toMatchObject({
			id: "fast",
		});
		expect(resolveModelParameterValue("fast", catalog, "composer-2.5-fast")).toBe("true");
	});

	it("merges sibling variants from an earlier model listing", () => {
		const merged = mergeModelCatalogs(
			[{ modelId: "composer-2.5-fast", name: "Composer 2.5 Fast", current: true }],
			withCliModelParameters([
				{ modelId: "composer-2.5", name: "Composer 2.5" },
				{ modelId: "composer-2.5-fast", name: "Composer 2.5 Fast" },
			]),
		);

		expect(
			getModelParameter("fast", withCliModelParameters(merged), "composer-2.5-fast"),
		).toMatchObject({ id: "fast" });
	});

	it("derives the parameters again when a later listing has more variants", () => {
		const models = (...ids: string[]) => ids.map((modelId) => ({ modelId, name: modelId }));
		const earlier = withCliModelParameters(models("gpt-5.5-medium", "gpt-5.5-medium-fast"));
		const merged = mergeModelCatalogs(
			models("gpt-5.5-high", "gpt-5.5-medium", "auto"),
			earlier,
		);

		expect(merged.map((model) => model.modelId)).toEqual([
			"gpt-5.5-high",
			"gpt-5.5-medium",
			"auto",
			"gpt-5.5-medium-fast",
		]);
		expect(
			getModelParameter(
				"thinking",
				withCliModelParameters(merged),
				"gpt-5.5-medium",
			)?.values.map((option) => option.value),
		).toEqual(["medium", "high"]);
	});

	it("builds the SDK parameterized model selection used by Zed controls", () => {
		const catalog = [
			{
				modelId: "composer-2.5",
				name: "Composer 2.5",
				parameters: [
					{
						id: "fast",
						values: [{ value: "false" }, { value: "true" }],
					},
					{
						id: "thinking",
						values: [{ value: "medium" }, { value: "high" }],
					},
				],
			},
		];

		expect(buildSdkModelSelection("composer-2.5", catalog, "high", "true")).toEqual({
			id: "composer-2.5",
			params: [
				{ id: "thinking", value: "high" },
				{ id: "fast", value: "true" },
			],
		});
	});

	it("preserves the SDK reasoning parameter id behind the thinking selector", () => {
		const catalog = [
			{
				modelId: "gpt-5.6-sol",
				name: "GPT-5.6 Sol",
				parameters: [
					{
						id: "reasoning",
						values: [{ value: "low" }, { value: "high" }],
					},
					{
						id: "fast",
						values: [{ value: "false" }, { value: "true" }],
					},
				],
			},
		];

		expect(buildSdkModelSelection("gpt-5.6-sol", catalog, "high", "true")).toEqual({
			id: "gpt-5.6-sol",
			params: [
				{ id: "reasoning", value: "high" },
				{ id: "fast", value: "true" },
			],
		});
	});

	it("sends the selected context window and ignores values the model does not offer", () => {
		const catalog = [
			{
				modelId: "gpt-5.6-sol",
				name: "GPT-5.6 Sol",
				parameters: [
					{
						id: "context",
						values: [{ value: "272k" }, { value: "1m" }],
					},
				],
			},
		];

		expect(buildSdkModelSelection("gpt-5.6-sol", catalog, undefined, undefined, "1m")).toEqual({
			id: "gpt-5.6-sol",
			params: [{ id: "context", value: "1m" }],
		});
		expect(buildSdkModelSelection("gpt-5.6-sol", catalog, undefined, undefined, "2m")).toEqual({
			id: "gpt-5.6-sol",
		});
	});

	it("converts SDK context values to token counts", () => {
		expect(contextWindowTokens("272k")).toBe(272_000);
		expect(contextWindowTokens("1m")).toBe(1_000_000);
		expect(contextWindowTokens("1.5M")).toBe(1_500_000);
		expect(contextWindowTokens("200000")).toBe(200_000);
		expect(contextWindowTokens("max")).toBeUndefined();
		expect(contextWindowTokens(undefined)).toBeUndefined();
	});
});

describe("thinking parameter selection", () => {
	const claude = {
		modelId: "claude-opus-5",
		name: "Opus 5",
		parameters: [
			{ id: "thinking", values: [{ value: "false" }, { value: "true" }] },
			{ id: "effort", values: [{ value: "low" }, { value: "max" }] },
		],
		variants: [
			{
				params: [
					{ id: "thinking", value: "false" },
					{ id: "effort", value: "low" },
				],
			},
			{
				params: [
					{ id: "thinking", value: "true" },
					{ id: "effort", value: "low" },
				],
				isDefault: true,
			},
			{
				params: [
					{ id: "thinking", value: "true" },
					{ id: "effort", value: "max" },
				],
			},
		],
	};

	it("prefers a multi-level effort parameter over an on/off thinking parameter", () => {
		expect(getModelParameter("thinking", [claude], claude.modelId)?.id).toBe("effort");
	});

	it("recognizes reasoning_effort", () => {
		const grok = {
			modelId: "grok",
			name: "Grok",
			parameters: [{ id: "reasoning_effort", values: [{ value: "low" }, { value: "high" }] }],
		};
		expect(getModelParameter("thinking", [grok], "grok")?.id).toBe("reasoning_effort");
	});

	it("keeps an on/off thinking parameter when it is the only one", () => {
		const haiku = {
			modelId: "claude-haiku-4-5",
			name: "Haiku",
			parameters: [{ id: "thinking", values: [{ value: "false" }, { value: "true" }] }],
		};
		expect(getModelParameter("thinking", [haiku], "claude-haiku-4-5")?.id).toBe("thinking");
	});

	it("sends the default thinking switch value with the selected effort", () => {
		expect(buildSdkModelSelection("claude-opus-5", [claude], "low")).toEqual({
			id: "claude-opus-5",
			params: [
				{ id: "effort", value: "low" },
				{ id: "thinking", value: "true" },
			],
		});
		expect(buildSdkModelSelection("claude-opus-5", [claude], "max").params).toContainEqual({
			id: "thinking",
			value: "true",
		});
	});
});

describe("CLI variants with a thinking switch and levels", () => {
	const catalog = withCliModelParameters(
		["opus-high", "opus-high-thinking", "opus-max", "opus-max-thinking"].map((modelId) => ({
			modelId,
			name: modelId,
		})),
	);

	it("keeps the level when thinking is switched on", () => {
		expect(applyModelParameter("thinking", catalog, "opus-max", "true")).toBe(
			"opus-max-thinking",
		);
	});

	it("changes the level of models that always think", () => {
		const thinkingOnly = withCliModelParameters([
			{ modelId: "opus-high-thinking", name: "High" },
			{ modelId: "opus-high-thinking-fast", name: "High Fast" },
			{ modelId: "opus-max-thinking", name: "Max" },
		]);
		expect(applyModelParameter("thinking", thinkingOnly, "opus-high-thinking", "max")).toBe(
			"opus-max-thinking",
		);
		expect(
			applyModelParameter("thinking", thinkingOnly, "opus-high-thinking-fast", "max"),
		).toBe("opus-max-thinking");
	});
});

describe("SDK catalogs with similar model ids", () => {
	const reasoning = { id: "reasoning", values: [{ value: "low" }, { value: "high" }] };
	const fast = { id: "fast", values: [{ value: "false" }, { value: "true" }] };
	const listed: CursorModelDescriptor[] = [
		{
			modelId: "gpt-5.1-codex",
			name: "Codex",
			aliases: ["codex"],
			parameters: [reasoning],
			variants: [
				{ params: [{ id: "reasoning", value: "low" }] },
				{ params: [{ id: "reasoning", value: "high" }], isDefault: true },
			],
		},
		{ modelId: "gpt-5.1-codex-max", name: "Codex Max", parameters: [reasoning, fast] },
		{ modelId: "grok-4", name: "Grok 4" },
		{ modelId: "grok-4-fast", name: "Grok 4 Fast" },
	];
	const catalog = withCliModelParameters(listed);

	it("keeps the selected model and its own parameters", () => {
		expect(buildSdkModelSelection("gpt-5.1-codex", catalog, "high", "true")).toEqual({
			id: "gpt-5.1-codex",
			params: [{ id: "reasoning", value: "high" }],
		});
		expect(getModelParameter("thinking", catalog, "gpt-5.1-codex")).toBe(reasoning);
		expect(getModelParameter("fast", catalog, "gpt-5.1-codex")).toBeUndefined();
		expect(applyModelParameter("thinking", catalog, "gpt-5.1-codex", "high")).toBe(
			"gpt-5.1-codex",
		);
		expect(applyModelParameter("fast", catalog, "gpt-5.1-codex", "true")).toBeUndefined();
	});

	it("prefers the base model for an id that is not listed", () => {
		expect(findParameterModelInCatalog(catalog, "gpt-5.1-codex-high")?.modelId).toBe(
			"gpt-5.1-codex",
		);
		expect(findParameterModelInCatalog(catalog, "gpt-5.1-codex-max-fast")?.modelId).toBe(
			"gpt-5.1-codex-max",
		);
	});

	it("does not invent parameters for models that list none", () => {
		expect(catalog.slice(1)).toEqual(listed);
		expect(buildSdkModelSelection("grok-4-fast", catalog, undefined, "true")).toEqual({
			id: "grok-4-fast",
		});
	});

	it("offers a listed fast sibling as the fast control", () => {
		expect(resolveModelParameterValue("fast", catalog, "grok-4")).toBe("false");
		expect(resolveModelParameterValue("fast", catalog, "grok-4-fast")).toBe("true");
		expect(applyModelParameter("fast", catalog, "grok-4", "true")).toBe("grok-4-fast");
		expect(applyModelParameter("fast", catalog, "grok-4-fast", "false")).toBe("grok-4");
		expect(applyModelParameter("fast", catalog, "grok-4", "max")).toBeUndefined();
	});

	it("derives the same CLI parameters again from its own output", () => {
		const cli = withCliModelParameters([
			{ modelId: "gpt-5.5-medium", name: "GPT-5.5" },
			{ modelId: "gpt-5.5-high", name: "GPT-5.5 High" },
		]);
		const extended = withCliModelParameters([
			...cli,
			{ modelId: "composer-2", name: "Composer 2" },
			{ modelId: "composer-2-fast", name: "Composer 2 Fast" },
		]);

		expect(extended.slice(0, cli.length)).toEqual(cli);
		expect(extended.at(-1)?.parameters?.map((parameter) => parameter.id)).toEqual(["fast"]);
	});

	it("resolves the configured value, then the model default, then the first value", () => {
		const thinkingLevel = (modelId: string, configured?: string) =>
			resolveModelParameterValue("thinking", catalog, modelId, configured);
		expect(thinkingLevel("gpt-5.1-codex", "low")).toBe("low");
		expect(thinkingLevel("gpt-5.1-codex", "ultra")).toBe("high");
		expect(thinkingLevel("gpt-5.1-codex-max")).toBe("low");
		expect(thinkingLevel("grok-4", "low")).toBeUndefined();
	});

	it("resolves aliases", () => {
		expect(resolveModelId("codex", catalog)).toBe("gpt-5.1-codex");
		expect(resolveModelId("codex[reasoning=high]", catalog)).toBe("gpt-5.1-codex");
		expect(buildSdkModelSelection("codex", catalog, "low")).toEqual({
			id: "gpt-5.1-codex",
			params: [{ id: "reasoning", value: "low" }],
		});
	});

	it("prefers a listed id over an alias of another model", () => {
		const models = [
			{ modelId: "new", name: "New", aliases: ["old"] },
			{ modelId: "old", name: "Old" },
		];
		expect(resolveModelId("old", models)).toBe("old");
	});

	it.each([
		["gpt-5.1-codex", true],
		["codex", true],
		["gpt-5.1-codex[reasoning=high]", true],
		["gpt-5.1-codex-max-fast", true],
		["default[]", true],
		["no-such-model", false],
		["no-such-model[fast=true]", false],
		["grok-4[unknown=1]", false],
		["", false],
		["  ", false],
	])("reports whether %j is known", (modelId, known) => {
		expect(isKnownModelId(modelId, catalog)).toBe(known);
	});

	it("knows the fast variant of a listed model without parameters", () => {
		const models = withCliModelParameters([{ modelId: "composer-2.5", name: "Composer" }]);
		expect(isKnownModelId("composer-2.5-fast", models)).toBe(true);
	});

	it("accepts every id except an empty one when only Auto is listed", () => {
		expect(isKnownModelId("some-model", withCliModelParameters([]))).toBe(true);
		expect(isKnownModelId("some-model", [])).toBe(true);
		expect(isKnownModelId("", [])).toBe(false);
	});
});

describe("bracket parameters", () => {
	it.each([
		["gpt-5.6[reasoning=High, fast=true]", { thinkingLevel: "high", fastValue: "true" }],
		["gpt-5.6[fast=false]", { fastValue: "false" }],
		["gpt-5.6[]", {}],
		["gpt-5.6[context=1m,reasoning=high]", { contextValue: "1m", thinkingLevel: "high" }],
		["gpt-5.6[context=1m]", { contextValue: "1m" }],
		["gpt-5.6[fast=maybe]", {}],
		["gpt-5.6", {}],
		["default[fast=true]", {}],
	])("reads the values of %s", (modelId, expected) => {
		expect(modelParametersFromId(modelId)).toEqual(expected);
	});
});

describe("CLI ids in an SDK catalog", () => {
	const model = (modelId: string, reasoning: string[], fast = false): CursorModelDescriptor => ({
		modelId,
		name: modelId,
		parameters: [
			{ id: "reasoning", values: reasoning.map((value) => ({ value })) },
			...(fast ? [{ id: "fast", values: [{ value: "false" }, { value: "true" }] }] : []),
		],
	});
	const catalog = [
		model("gpt-5.6", ["high", "extra-high"], true),
		model("gpt-5.1-codex", ["low", "high"]),
		model("gpt-5.1-codex-max", ["low", "high"], true),
		{
			modelId: "haiku",
			name: "Haiku",
			parameters: [{ id: "thinking", values: [{ value: "false" }, { value: "true" }] }],
		},
		{ modelId: "grok-4", name: "Grok 4" },
	];

	it.each([
		["gpt-5.6-xhigh-fast", "gpt-5.6", { thinkingLevel: "extra-high", fastValue: "true" }],
		["gpt-5.6-high", "gpt-5.6", { thinkingLevel: "high" }],
		["gpt-5.6-fast", "gpt-5.6", { fastValue: "true" }],
		["gpt-5.6-high-fast[fast=false]", "gpt-5.6", { thinkingLevel: "high", fastValue: "false" }],
		["haiku-thinking", "haiku", { thinkingLevel: "true" }],
		["gpt-5.6-low", "gpt-5.6", {}],
		["gpt-5.1-codex-max", "gpt-5.1-codex-max", {}],
		["gpt-5.1-codex-max-fast", "gpt-5.1-codex-max", { fastValue: "true" }],
		["grok-4-high", "grok-4-high", {}],
	])("reads %s as %s with its values", (modelId, resolved, parameters) => {
		expect(resolveModelId(modelId, catalog)).toBe(resolved);
		expect(modelParametersFromId(modelId, catalog)).toEqual(parameters);
	});

	it("leaves the ids of a CLI catalog unchanged", () => {
		const cli = withCliModelParameters([
			{ modelId: "gpt-5.5", name: "GPT-5.5" },
			{ modelId: "gpt-5.5-fast", name: "GPT-5.5 Fast" },
		]);
		expect(resolveModelId("gpt-5.5-high", cli)).toBe("gpt-5.5-high");
		expect(modelParametersFromId("gpt-5.5-high-fast", cli)).toEqual({});
	});
});

describe("parameter option names", () => {
	it("falls back to the fast labels and then to the value", () => {
		expect(modelParameterOptionName("fast", { value: "true" })).toBe("Fast");
		expect(modelParameterOptionName("fast", { value: "false", displayName: " " })).toBe(
			"Default",
		);
		expect(modelParameterOptionName("context", { value: "1m" })).toBe("1m");
		expect(modelParameterOptionName("context", { value: "1m", displayName: "1M" })).toBe("1M");
	});
});

describe("Max Mode metadata", () => {
	const catalog = [
		{
			modelId: "claude-opus",
			name: "Opus",
			parameters: [
				{
					id: "context",
					values: [{ value: "200k" }, { value: "1m" }],
				},
			],
			variants: [
				{ params: [{ id: "context", value: "200k" }], isDefault: true },
				{ params: [{ id: "context", value: "1m" }], isMaxMode: true },
			],
		},
		{
			modelId: "max-only",
			name: "Max only",
			variants: [{ params: [], isMaxMode: true }],
		},
	];

	it("marks parameter values whose variants all need Max Mode", () => {
		expect(parameterValueRequiresMaxMode(catalog, "claude-opus", "context", "1m")).toBe(true);
		expect(parameterValueRequiresMaxMode(catalog, "claude-opus", "context", "200k")).toBe(
			false,
		);
		expect(parameterValueRequiresMaxMode(catalog, "claude-opus", "context", "5m")).toBe(false);
	});

	it("marks models whose variants all need Max Mode", () => {
		expect(modelRequiresMaxMode(catalog, "max-only")).toBe(true);
		expect(modelRequiresMaxMode(catalog, "claude-opus")).toBe(false);
		expect(modelRequiresMaxMode(catalog, "unknown")).toBe(false);
	});

	it("adds a label only when Max Mode is required", () => {
		expect(withMaxModeLabel("1M", true)).toBe("1M (Max Mode)");
		expect(withMaxModeLabel("200K", false)).toBe("200K");
	});
});
