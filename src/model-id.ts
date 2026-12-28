import type { ModelSelection } from "@cursor/sdk";
import type {
	CursorModelDescriptor,
	ModelParameterDescriptor,
	ModelParameterOption,
	ModelVariantDescriptor,
} from "./model-types.js";

export const THINKING_PARAM_ID = "thinking";
export const FAST_PARAM_ID = "fast";
export const CONTEXT_PARAM_ID = "context";

/** The ACP controls for model parameters. The ids are also the ACP config option ids. */
export const MODEL_PARAMETER_IDS = [FAST_PARAM_ID, THINKING_PARAM_ID, CONTEXT_PARAM_ID] as const;
export type ModelParameterId = (typeof MODEL_PARAMETER_IDS)[number];

const THINKING_PARAM_IDS = [THINKING_PARAM_ID, "reasoning_effort", "reasoning", "effort"];

const FAST_SUFFIX = "-fast";

const AUTO_MODEL: CursorModelDescriptor = {
	modelId: "auto",
	name: "Auto",
};

const THINKING_LEVELS = ["none", "low", "medium", "high", "xhigh", "extra-high", "max"];

const THINKING_LEVEL_LABELS: Record<string, string> = {
	none: "None",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra High",
	"extra-high": "Extra High",
	max: "Max",
	true: "On",
	false: "Off",
};

/** The fast control for models that offer it as a separate `-fast` model id. */
const FAST_VARIANT_PARAMETER: ModelParameterDescriptor = {
	id: FAST_PARAM_ID,
	displayName: "Fast",
	values: [
		{ value: "false", displayName: "Default" },
		{ value: "true", displayName: "Fast" },
	],
};

interface BracketParameters {
	thinkingLevel?: string;
	fastValue?: string;
}

interface CliVariantInfo {
	modelId: string;
	groupId: string;
	fast: boolean;
	level?: string;
	thinking?: boolean;
}

function parseLegacyModelId(
	modelId: string,
): { baseModelId: string; parameters: BracketParameters } | null {
	const match = modelId.trim().match(/^([^[\]]+)\[([^[\]]*)\]$/);
	if (!match) {
		return null;
	}

	const [, baseModelId = "", rawOptions = ""] = match;
	const parameters: BracketParameters = {};
	if (rawOptions.trim()) {
		for (const rawEntry of rawOptions.split(",")) {
			const [rawKey, rawValue] = rawEntry.split("=", 2);
			if (!rawKey || !rawValue) {
				return null;
			}

			const key = rawKey.trim().toLowerCase();
			const value = rawValue.trim().toLowerCase();
			if (key === FAST_PARAM_ID && (value === "true" || value === "false")) {
				parameters.fastValue = value;
			} else if (THINKING_PARAM_IDS.includes(key)) {
				parameters.thinkingLevel = value;
			} else {
				return null;
			}
		}
	}

	return { baseModelId: baseModelId.trim(), parameters };
}

/**
 * The parameter values in a bracket id such as `gpt-5.6[reasoning=high,fast=true]`. SDK models
 * have no model id per value, so `resolveModelId` cannot express these values for them.
 */
export function modelParametersFromId(modelId: string): BracketParameters {
	return isDefaultModelAlias(modelId) ? {} : (parseLegacyModelId(modelId)?.parameters ?? {});
}

function isDefaultModelAlias(modelId: string): boolean {
	return /^default(?:\[[^[\]]*\])?$/i.test(modelId.trim());
}

function stripFastSuffix(modelId: string): string {
	return modelId.endsWith(FAST_SUFFIX) ? modelId.slice(0, -FAST_SUFFIX.length) : modelId;
}

export function normalizeModelId(modelId: string): string {
	const trimmed = modelId.trim();
	if (isDefaultModelAlias(trimmed)) {
		return "auto";
	}

	const parsed = parseLegacyModelId(trimmed);
	if (!parsed || parsed.parameters.thinkingLevel) {
		return trimmed;
	}

	switch (parsed.parameters.fastValue) {
		case "true":
			return `${stripFastSuffix(parsed.baseModelId)}${FAST_SUFFIX}`;
		case "false":
			return stripFastSuffix(parsed.baseModelId);
		default:
			return parsed.baseModelId;
	}
}

function normalizeModelCatalog(models: CursorModelDescriptor[]): CursorModelDescriptor[] {
	const normalized = models.map((model) => {
		const modelId = normalizeModelId(model.modelId);
		if (modelId === "auto") {
			return { ...model, modelId: "auto", name: "Auto" };
		}
		return model.modelId === modelId ? model : { ...model, modelId };
	});

	const seen = new Set<string>();
	return normalized.filter((model) => {
		if (seen.has(model.modelId)) {
			return false;
		}
		seen.add(model.modelId);
		return true;
	});
}

export function ensureAutoModel(models: CursorModelDescriptor[]): CursorModelDescriptor[] {
	const normalized = normalizeModelCatalog(models);
	if (normalized.some((model) => model.modelId === AUTO_MODEL.modelId)) {
		return normalized;
	}

	return [AUTO_MODEL, ...normalized];
}

/** Convert the ACP model plus its Zed config controls to the SDK's parameterized model shape. */
export function buildSdkModelSelection(
	modelId: string,
	modelCatalog?: CursorModelDescriptor[],
	thinkingLevel?: string,
	fastValue?: string,
	contextValue?: string,
): ModelSelection {
	const normalizedModelId = normalizeModelId(modelId);
	if (normalizedModelId === "auto") {
		return { id: normalizedModelId };
	}

	const parameterModel = findParameterModelInCatalog(modelCatalog, normalizedModelId);
	const thinkingParameter = getOwnParameter(THINKING_PARAM_ID, parameterModel);
	const params: NonNullable<ModelSelection["params"]> = [];
	for (const [parameter, value] of [
		[thinkingParameter, thinkingLevel],
		[getOwnParameter(FAST_PARAM_ID, parameterModel), fastValue],
		[getOwnParameter(CONTEXT_PARAM_ID, parameterModel), contextValue],
	] as const) {
		if (parameter && value && hasParameterValue(parameter, value)) {
			params.push({ id: parameter.id, value });
		}
	}
	const thinkingSwitchValue = companionThinkingSwitchValue(
		parameterModel,
		thinkingParameter,
		params,
	);
	if (thinkingSwitchValue) {
		params.push({ id: THINKING_PARAM_ID, value: thinkingSwitchValue });
	}

	return {
		id: parameterModel?.modelId ?? normalizedModelId,
		...(params.length > 0 ? { params } : {}),
	};
}

export function resolveModelId(
	modelId: string | undefined,
	models: CursorModelDescriptor[],
): string | undefined {
	if (typeof modelId !== "string") {
		return undefined;
	}

	const normalized = normalizeModelId(modelId);
	if (normalized.length === 0) {
		return undefined;
	}

	const parsed = parseLegacyModelId(modelId);
	const { thinkingLevel, fastValue } = parsed?.parameters ?? {};
	if (!parsed || (!thinkingLevel && !fastValue)) {
		return findModelInCatalog(models, normalized)?.modelId ?? normalized;
	}

	const catalog = withCliModelParameters(models);
	let resolved = resolveModelId(parsed.baseModelId, catalog);
	if (thinkingLevel) {
		resolved =
			applyModelParameter(THINKING_PARAM_ID, catalog, resolved, thinkingLevel) ?? resolved;
	}
	if (fastValue) {
		resolved = applyModelParameter(FAST_PARAM_ID, catalog, resolved, fastValue) ?? resolved;
	}
	return resolved;
}

/**
 * True when the id selects a listed model, directly, by alias, or as a parameter or fast variant.
 * Every id passes when the catalog has only Auto, because then the model listing failed.
 */
export function isKnownModelId(modelId: string, models: CursorModelDescriptor[]): boolean {
	const resolved = resolveModelId(modelId, models);
	if (!resolved) {
		return false;
	}
	return (
		models.every((model) => model.modelId === AUTO_MODEL.modelId) ||
		findParameterModelInCatalog(models, resolved) !== undefined ||
		getModelParameter(FAST_PARAM_ID, models, resolved) !== undefined
	);
}

const CLI_VARIANT_PATTERN = new RegExp(
	`^(?<group>.+?)(?:-(?<level>${THINKING_LEVELS.join("|")}))?` +
		`(?<thinking>-thinking(?:-(?<thinkingLevel>${THINKING_LEVELS.join("|")}))?)?` +
		`(?<fast>${FAST_SUFFIX})?$`,
);

function parseCliVariant(modelId: string): CliVariantInfo {
	const groups = modelId.match(CLI_VARIANT_PATTERN)?.groups;
	return {
		modelId,
		groupId: groups?.group ?? modelId,
		fast: Boolean(groups?.fast),
		level: groups?.thinkingLevel ?? groups?.level,
		thinking: groups?.thinking ? true : undefined,
	};
}

function allVariantInfo(models: CursorModelDescriptor[]): CliVariantInfo[] {
	const parsed = models.map((model) => parseCliVariant(model.modelId));
	const byGroup = new Map<string, CliVariantInfo[]>();
	for (const info of parsed) {
		const entries = byGroup.get(info.groupId) ?? [];
		entries.push(info);
		byGroup.set(info.groupId, entries);
	}

	return parsed.map((info) => {
		const siblings = byGroup.get(info.groupId) ?? [];
		const hasLevelSiblings = siblings.some((sibling) => sibling.level);
		const hasThinkingSiblings = siblings.some((sibling) => sibling.thinking === true);
		return {
			...info,
			level: info.level ?? (hasLevelSiblings ? "medium" : undefined),
			thinking: info.thinking ?? (hasThinkingSiblings ? false : undefined),
		};
	});
}

/** Variants derived from CLI ids always have a model id, and variants from the SDK never do. */
function hasSdkMetadata(model: CursorModelDescriptor): boolean {
	return model.variants?.length
		? model.variants.some((variant) => !variant.modelId)
		: Boolean(model.parameters?.length);
}

/**
 * Derive parameters from CLI ids such as `gpt-5.5-high-fast`. The SDK lists parameters itself,
 * and similar ids are separate models there, so SDK catalogs stay as they are.
 */
export function withCliModelParameters(models: CursorModelDescriptor[]): CursorModelDescriptor[] {
	const normalized = ensureAutoModel(models);
	if (normalized.some(hasSdkMetadata)) {
		return normalized;
	}

	const infos = allVariantInfo(normalized);
	return normalized.map((model, index) => {
		const info = infos[index];
		if (!info || model.modelId === "auto" || model.variants?.length) {
			return model;
		}

		const group = infos.filter((candidate) => candidate.groupId === info.groupId);
		const sameLevel = group.filter((candidate) => candidate.level === info.level);
		const sameThinking = group.filter((candidate) => candidate.thinking === info.thinking);
		const isThinkingSwitch = sameLevel.some(
			(candidate) => candidate.thinking !== info.thinking,
		);
		const siblings = isThinkingSwitch ? sameLevel : sameThinking;
		if (siblings.length < 2) {
			return model;
		}

		const parameters: ModelParameterDescriptor[] = [];
		if (
			sameLevel.some(
				(candidate) => candidate.thinking === info.thinking && candidate.fast !== info.fast,
			)
		) {
			parameters.push(FAST_VARIANT_PARAMETER);
		}

		const thinkingValues = isThinkingSwitch
			? ["false", "true"]
			: THINKING_LEVELS.filter((level) =>
					siblings.some((candidate) => candidate.level === level),
				);
		if (thinkingValues.length > 1) {
			parameters.push({
				id: THINKING_PARAM_ID,
				displayName: "Thinking",
				values: thinkingValues.map((value) => ({
					value,
					displayName: THINKING_LEVEL_LABELS[value],
				})),
			});
		}

		const variants = siblings.map((candidate) => {
			const thinkingValue = isThinkingSwitch ? String(candidate.thinking) : candidate.level;
			return {
				modelId: candidate.modelId,
				params: [
					{ id: FAST_PARAM_ID, value: String(candidate.fast) },
					...(thinkingValue ? [{ id: THINKING_PARAM_ID, value: thinkingValue }] : []),
				],
				isDefault: candidate.modelId === model.modelId,
			};
		});

		return { ...model, ...(parameters.length > 0 ? { parameters } : {}), variants };
	});
}

function findModelInCatalog(
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
): CursorModelDescriptor | undefined {
	if (!modelCatalog || typeof modelId !== "string") {
		return undefined;
	}

	const normalized = normalizeModelId(modelId);
	return (
		modelCatalog.find((model) => model.modelId === normalized) ??
		modelCatalog.find((model) => model.aliases?.includes(normalized))
	);
}

/** Keep sibling variants when a later model listing is temporarily incomplete. */
export function mergeModelCatalogs(
	primary: CursorModelDescriptor[],
	fallback: CursorModelDescriptor[] | undefined,
): CursorModelDescriptor[] {
	if (!fallback || fallback.length === 0) {
		return primary;
	}

	const byId = new Map<string, CursorModelDescriptor>();
	for (const model of fallback) {
		byId.set(normalizeModelId(model.modelId), model);
	}
	for (const model of primary) {
		const modelId = normalizeModelId(model.modelId);
		const previous = byId.get(modelId);
		if (!previous) {
			byId.set(modelId, model);
			continue;
		}

		byId.set(modelId, {
			...previous,
			...model,
			parameters: model.parameters?.length ? model.parameters : previous.parameters,
			variants: model.variants?.length ? model.variants : previous.variants,
		});
	}

	return [...byId.values()];
}

function modelGroupId(modelId: string): string {
	return parseCliVariant(normalizeModelId(modelId)).groupId;
}

function parameterMetadataScore(model: CursorModelDescriptor): number {
	return MODEL_PARAMETER_IDS.filter((id) => getOwnParameter(id, model)).length;
}

/**
 * The model whose parameters apply to an id. A listed model always describes itself. An id that
 * is not listed gets the parameters of its base model, or else of the best described model with
 * the same base name.
 */
export function findParameterModelInCatalog(
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
): CursorModelDescriptor | undefined {
	if (!modelCatalog || typeof modelId !== "string") {
		return undefined;
	}

	const direct = findModelInCatalog(modelCatalog, modelId);
	if (direct) {
		return direct;
	}

	const normalized = normalizeModelId(modelId);
	const groupId = modelGroupId(normalized);
	const base =
		findModelInCatalog(modelCatalog, stripFastSuffix(normalized)) ??
		findModelInCatalog(modelCatalog, groupId);
	const candidates = base
		? [base]
		: modelCatalog.filter((model) => modelGroupId(model.modelId) === groupId);

	let best: CursorModelDescriptor | undefined;
	let bestScore = 0;
	for (const candidate of candidates) {
		const score = parameterMetadataScore(candidate);
		if (score > bestScore) {
			best = candidate;
			bestScore = score;
		}
	}
	return best;
}

function variantParamValue(
	variant: ModelVariantDescriptor | undefined,
	parameterId: string,
): string | undefined {
	return variant?.params.find((param) => param.id === parameterId)?.value;
}

function findVariantInModel(
	model: CursorModelDescriptor | undefined,
	modelId: string | undefined,
): ModelVariantDescriptor | undefined {
	if (!model?.variants?.length || typeof modelId !== "string") {
		return undefined;
	}

	const normalized = normalizeModelId(modelId);
	return model.variants.find(
		(variant) =>
			typeof variant.modelId === "string" && normalizeModelId(variant.modelId) === normalized,
	);
}

/** The model id of the variant that differs from the current one only in the given parameter. */
function findVariantModelId(
	model: CursorModelDescriptor,
	modelId: string | undefined,
	parameterId: string,
	value: string,
): string | undefined {
	const currentVariant =
		findVariantInModel(model, modelId) ?? model.variants?.find((variant) => variant.isDefault);
	const params = new Map(currentVariant?.params.map((param) => [param.id, param.value]));
	params.set(parameterId, value);

	const findMatch = () =>
		model.variants?.find(
			(variant) =>
				variant.modelId &&
				[...params].every(([id, wanted]) => variantParamValue(variant, id) === wanted),
		)?.modelId;
	const exact = findMatch();
	if (exact || parameterId === FAST_PARAM_ID) {
		return exact;
	}

	// Not every thinking level has a fast variant.
	params.delete(FAST_PARAM_ID);
	return findMatch();
}

/** The listed model whose id differs from this one only by the `-fast` suffix. */
function findFastSibling(
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
): CursorModelDescriptor | undefined {
	if (typeof modelId !== "string") {
		return undefined;
	}
	const normalized = normalizeModelId(modelId);
	const siblingId = normalized.endsWith(FAST_SUFFIX)
		? stripFastSuffix(normalized)
		: `${normalized}${FAST_SUFFIX}`;
	return modelCatalog?.find((model) => model.modelId === siblingId);
}

function isFastModelId(modelId: string | undefined): boolean {
	return modelId !== undefined && normalizeModelId(modelId).endsWith(FAST_SUFFIX);
}

export function isBooleanParameter(parameter: ModelParameterDescriptor): boolean {
	return (
		parameter.values.length === 2 &&
		parameter.values.every((value) => value.value === "true" || value.value === "false")
	);
}

export function hasParameterValue(
	parameter: ModelParameterDescriptor | undefined,
	value: string | undefined,
): boolean {
	return parameter?.values.some((option) => option.value === value) ?? false;
}

/**
 * The catalog parameter behind an ACP control. For `thinking`, a multi-level parameter
 * (`reasoning_effort`, `reasoning`, `effort`, or leveled `thinking`) wins over an on/off
 * `thinking` parameter, because Claude models list both.
 */
function getOwnParameter(
	id: ModelParameterId,
	model: CursorModelDescriptor | undefined,
): ModelParameterDescriptor | undefined {
	const parameterIds = id === THINKING_PARAM_ID ? THINKING_PARAM_IDS : [id];
	const candidates = parameterIds.flatMap(
		(parameterId) =>
			model?.parameters?.filter(
				(entry) => entry.id === parameterId && entry.values.length > 0,
			) ?? [],
	);
	return candidates.find((parameter) => !isBooleanParameter(parameter)) ?? candidates[0];
}

/** The parameter that an ACP control can change for the selected model. */
export function getModelParameter(
	id: ModelParameterId,
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
): ModelParameterDescriptor | undefined {
	const parameter = getOwnParameter(id, findParameterModelInCatalog(modelCatalog, modelId));
	if (id === FAST_PARAM_ID && !parameter) {
		return findFastSibling(modelCatalog, modelId) ? FAST_VARIANT_PARAMETER : undefined;
	}
	// The level of an id that is not listed is unknown unless a variant names it.
	if (
		id === THINKING_PARAM_ID &&
		!findModelInCatalog(modelCatalog, modelId) &&
		!inferModelParameterValue(id, modelCatalog, modelId)
	) {
		return undefined;
	}
	return parameter;
}

/** The parameter value that the model id itself stands for. */
function inferModelParameterValue(
	id: ModelParameterId,
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
): string | undefined {
	const parameterModel = findParameterModelInCatalog(modelCatalog, modelId);
	const parameter = getOwnParameter(id, parameterModel);
	const variantValue =
		parameter && variantParamValue(findVariantInModel(parameterModel, modelId), parameter.id);
	if (variantValue && hasParameterValue(parameter, variantValue)) {
		return variantValue;
	}

	if (id === FAST_PARAM_ID && findFastSibling(modelCatalog, modelId)) {
		return String(isFastModelId(modelId));
	}
	return undefined;
}

/**
 * The value in effect for the selected model: the configured value when the model offers it, else
 * the value that the model id stands for, else the model default.
 */
export function resolveModelParameterValue(
	id: ModelParameterId,
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
	configuredValue?: string,
): string | undefined {
	const parameter = getModelParameter(id, modelCatalog, modelId);
	if (!parameter) {
		return undefined;
	}

	const candidates = [
		configuredValue,
		inferModelParameterValue(id, modelCatalog, modelId),
		defaultVariantValue(findParameterModelInCatalog(modelCatalog, modelId), parameter.id),
	];
	return (
		candidates.find((value) => hasParameterValue(parameter, value)) ??
		parameter.values[0]?.value
	);
}

/** The model id to select for a parameter value, or undefined when the model does not offer it. */
export function applyModelParameter(
	id: ModelParameterId,
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
	value: string,
): string | undefined {
	const parameterModel = findParameterModelInCatalog(modelCatalog, modelId);
	const parameter = getOwnParameter(id, parameterModel);
	if (parameterModel && parameter) {
		if (!hasParameterValue(parameter, value)) {
			return undefined;
		}
		return parameterModel.variants?.some((variant) => variant.modelId)
			? findVariantModelId(parameterModel, modelId, parameter.id, value)
			: parameterModel.modelId;
	}

	const fastSibling = id === FAST_PARAM_ID && findFastSibling(modelCatalog, modelId);
	if (!fastSibling || !hasParameterValue(FAST_VARIANT_PARAMETER, value)) {
		return undefined;
	}
	return value === String(isFastModelId(modelId)) ? modelId : fastSibling.modelId;
}

export function modelParameterOptionName(
	id: ModelParameterId,
	option: ModelParameterOption,
): string {
	return (
		option.displayName?.trim() ||
		(id === FAST_PARAM_ID &&
			FAST_VARIANT_PARAMETER.values.find((entry) => entry.value === option.value)
				?.displayName) ||
		option.value
	);
}

function defaultVariantValue(
	model: CursorModelDescriptor | undefined,
	parameterId: string,
): string | undefined {
	return variantParamValue(
		model?.variants?.find((variant) => variant.isDefault),
		parameterId,
	);
}

/**
 * When the `thinking` control drives an effort parameter, the model can also have an on/off
 * `thinking` parameter. Pick the value of a real variant that matches the other params,
 * preferring the default variant, so the SDK selection is not ambiguous.
 */
function companionThinkingSwitchValue(
	model: CursorModelDescriptor | undefined,
	thinkingParameter: ModelParameterDescriptor | undefined,
	params: Array<{ id: string; value: string }>,
): string | undefined {
	const thinkingSwitch = model?.parameters?.find((entry) => entry.id === THINKING_PARAM_ID);
	if (
		!thinkingSwitch ||
		thinkingSwitch === thinkingParameter ||
		!isBooleanParameter(thinkingSwitch)
	) {
		return undefined;
	}

	const matches = (model?.variants ?? []).filter((variant) =>
		params.every((param) => variantParamValue(variant, param.id) === param.value),
	);
	const switchValues = matches
		.map((variant) => variantParamValue(variant, THINKING_PARAM_ID))
		.filter((value): value is string => value === "true" || value === "false");
	const defaultValue = defaultVariantValue(model, THINKING_PARAM_ID);
	if (defaultValue && switchValues.includes(defaultValue)) {
		return defaultValue;
	}
	return switchValues.includes("true") ? "true" : switchValues[0];
}

/** True when the catalog lists variants for the model and every one of them needs Max Mode. */
export function modelRequiresMaxMode(
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
): boolean {
	const variants = findModelInCatalog(modelCatalog, modelId)?.variants ?? [];
	return variants.length > 0 && variants.every((variant) => variant.isMaxMode === true);
}

/** True when every catalog variant with this parameter value needs Max Mode. */
export function parameterValueRequiresMaxMode(
	modelCatalog: CursorModelDescriptor[] | undefined,
	modelId: string | undefined,
	parameterId: string,
	value: string,
): boolean {
	const variants = (findParameterModelInCatalog(modelCatalog, modelId)?.variants ?? []).filter(
		(variant) => variantParamValue(variant, parameterId) === value,
	);
	return variants.length > 0 && variants.every((variant) => variant.isMaxMode === true);
}

export function withMaxModeLabel(name: string, requiresMaxMode: boolean): string {
	return requiresMaxMode ? `${name} (Max Mode)` : name;
}

/** Token count for SDK context values such as `272k` or `1m`. */
export function contextWindowTokens(contextValue: string | undefined): number | undefined {
	const match = contextValue?.trim().match(/^(\d+(?:\.\d+)?)\s*([km])?$/i);
	if (!match?.[1]) {
		return undefined;
	}

	const multiplier =
		match[2]?.toLowerCase() === "m" ? 1_000_000 : match[2]?.toLowerCase() === "k" ? 1_000 : 1;
	return Math.round(Number(match[1]) * multiplier);
}

// The functions below serve cursor-acp-agent.ts until it uses the MODEL_PARAMETER_IDS functions.

type Catalog = CursorModelDescriptor[] | undefined;
type Model = CursorModelDescriptor | undefined;

const isValidValue = (id: ModelParameterId) => (model: Model, value: string | undefined) =>
	hasParameterValue(getOwnParameter(id, model), value);
const resolveDefault = (id: ModelParameterId) => (model: Model) =>
	model && resolveModelParameterValue(id, [model], model.modelId);
const getForModel = (id: ModelParameterId) => (catalog: Catalog, modelId: string | undefined) =>
	getModelParameter(id, catalog, modelId);
const inferValue = (id: ModelParameterId) => (catalog: Catalog, modelId: string | undefined) =>
	inferModelParameterValue(id, catalog, modelId);
const applyValue =
	(id: ModelParameterId) => (catalog: Catalog, modelId: string | undefined, value: string) =>
		applyModelParameter(id, catalog, modelId, value);

export const isValidFastValue = isValidValue(FAST_PARAM_ID);
export const isValidThinkingLevel = isValidValue(THINKING_PARAM_ID);
export const isValidContextValue = isValidValue(CONTEXT_PARAM_ID);
export const resolveDefaultFastValue = resolveDefault(FAST_PARAM_ID);
export const resolveDefaultThinkingLevel = resolveDefault(THINKING_PARAM_ID);
export const resolveDefaultContextValue = resolveDefault(CONTEXT_PARAM_ID);
export const getFastParameterForModel = getForModel(FAST_PARAM_ID);
export const getThinkingParameterForModel = getForModel(THINKING_PARAM_ID);
export const getContextParameterForModel = getForModel(CONTEXT_PARAM_ID);
export const inferFastValueFromModelId = inferValue(FAST_PARAM_ID);
export const inferThinkingValueFromModelId = inferValue(THINKING_PARAM_ID);
export const inferContextValueFromModelId = inferValue(CONTEXT_PARAM_ID);
export const applyFastValue = applyValue(FAST_PARAM_ID);
export const applyThinkingValue = applyValue(THINKING_PARAM_ID);
export const applyContextValue = applyValue(CONTEXT_PARAM_ID);
export const formatFastParameterOptionName = (value: string, displayName?: string) =>
	modelParameterOptionName(FAST_PARAM_ID, { value, displayName });
