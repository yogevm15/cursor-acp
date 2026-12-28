import { modelParametersFromId } from "./model-id.js";
import { normalizeModeId } from "./settings.js";
import type { SessionMeta } from "./session-storage.js";
import { isObject } from "./utils.js";

/** The settings that a session keeps when it is saved, resumed, or forked. */
export type SessionSettings = Pick<
	SessionMeta,
	"modeId" | "modelId" | "thinkingLevel" | "fastValue" | "contextValue"
>;

/** The non-standard keys that some ACP clients send for each config option, best first. */
const DEFAULT_KEYS = {
	mode: ["modeId", "mode_id", "mode", "defaultModeId", "default_mode"],
	model: ["modelId", "model_id", "model", "defaultModelId", "default_model"],
	thinking: [
		"thinkingLevel",
		"thinking_level",
		"thinking",
		"defaultThinkingLevel",
		"default_thinking_level",
		"defaultThinking",
		"default_thinking",
	],
	fast: ["fast", "defaultFast", "default_fast"],
	context: ["context", "defaultContext", "default_context"],
} as const;

type OptionId = keyof typeof DEFAULT_KEYS;

const CONFIG_OPTIONS_KEYS = ["defaultConfigOptions", "default_config_options"] as const;

/** Every top-level key that can hold session defaults, or an object with them. */
export const LOOSE_SESSION_DEFAULT_KEYS = [
	...Object.values(DEFAULT_KEYS).flat(),
	...CONFIG_OPTIONS_KEYS,
	"cursor",
] as const;

/** Non-standard session defaults on `initialize` or `session/new`. */
export type LooseSessionDefaults = Partial<
	Record<(typeof LOOSE_SESSION_DEFAULT_KEYS)[number], unknown>
>;

/** The objects of a request, or of a `_meta` object, that can hold session defaults. */
function containersOf(source: unknown): Record<string, unknown>[] {
	if (!isObject(source)) {
		return [];
	}
	const meta = isObject(source._meta) ? source._meta : undefined;
	return [source, meta, source.cursor, meta?.cursor].filter(isObject);
}

function candidatesFor(id: OptionId, source: unknown): unknown[] {
	return containersOf(source).flatMap((container) => [
		...DEFAULT_KEYS[id].map((key) => container[key]),
		...CONFIG_OPTIONS_KEYS.map((key) => {
			const options = container[key];
			return isObject(options) ? options[id] : undefined;
		}),
	]);
}

function readText(value: unknown): string | undefined {
	return typeof value === "string" ? value.trim() || undefined : undefined;
}

function readParameterValue(value: unknown): string | undefined {
	return typeof value === "boolean" ? String(value) : readText(value);
}

function readModeId(value: unknown): SessionSettings["modeId"] {
	return normalizeModeId(readText(value) ?? "") ?? undefined;
}

/** Reads the session defaults of untrusted objects; an earlier source wins over a later one. */
export function extractSessionDefaults(...sources: unknown[]): SessionSettings {
	const first = <T>(id: OptionId, read: (value: unknown) => T | undefined): T | undefined =>
		sources
			.flatMap((source) => candidatesFor(id, source))
			.map(read)
			.find((value) => value !== undefined);

	return {
		modeId: first("mode", readModeId),
		modelId: first("model", readText),
		thinkingLevel: first("thinking", readParameterValue),
		fastValue: first("fast", readParameterValue),
		contextValue: first("context", readParameterValue),
	};
}

/**
 * Fills the settings that are missing from the defaults. Values that the model ID names, as
 * in `gpt-5.6[reasoning=high]`, win over the defaults.
 */
export function withDefaultSettings(
	settings: SessionSettings,
	defaults: SessionSettings,
): SessionSettings {
	const modelId = settings.modelId ?? defaults.modelId;
	const named = modelParametersFromId(modelId ?? "");
	return {
		modeId: settings.modeId ?? defaults.modeId,
		modelId,
		thinkingLevel: settings.thinkingLevel ?? named.thinkingLevel ?? defaults.thinkingLevel,
		fastValue: settings.fastValue ?? named.fastValue ?? defaults.fastValue,
		contextValue: settings.contextValue ?? named.contextValue ?? defaults.contextValue,
	};
}
