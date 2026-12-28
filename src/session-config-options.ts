import {
	type ClientCapabilities,
	type InitialSessionConfigOption,
	RequestError,
	type SessionConfigOption,
} from "@agentclientprotocol/sdk/unstable";
import type { LegacySessionModels } from "./legacy-session-models.js";
import {
	applyModelParameter,
	findSdkModelForCliId,
	getModelParameter,
	hasParameterValue,
	inferModelParameterValue,
	isBooleanParameter,
	isKnownModelId,
	mergeModelCatalogs,
	MODEL_PARAMETER_IDS,
	type ModelParameterId,
	modelParameterOptionName,
	modelParametersFromId,
	modelRequiresMaxMode,
	parameterValueRequiresMaxMode,
	resolveModelId,
	resolveModelParameterValue,
	withCliModelParameters,
	withMaxModeLabel,
} from "./model-id.js";
import type { CursorModelDescriptor } from "./model-types.js";
import { isBusy, persistSessionMeta, type SessionState } from "./session-state.js";
import { availableModes, normalizeModeId, type SessionModeId } from "./settings.js";

/** The config option of each model parameter, and the session fields with its values. */
const MODEL_CONTROLS = {
	fast: {
		value: "fastValue",
		configured: "configuredFastValue",
		name: "Fast",
		description: "Fast response variant for the selected model",
		category: "speed",
		label: "fast mode",
		unsupported: "Fast mode is not supported for the current model",
	},
	thinking: {
		value: "thinkingLevel",
		configured: "configuredThinkingLevel",
		name: "Thinking",
		description: "Thinking or reasoning level for the selected model",
		category: "thought_level",
		label: "thinking level",
		unsupported: "Thinking level is not supported for the current model",
	},
	context: {
		value: "contextValue",
		configured: "configuredContextValue",
		name: "Context",
		description: "Maximum context window for the selected model",
		category: "model_config",
		label: "context window",
		unsupported: "Context window selection is not supported for the current model",
	},
} as const satisfies Record<ModelParameterId, Record<string, string>>;

export function buildConfigOptions(
	session: SessionState,
	clientCapabilities: ClientCapabilities | undefined,
): SessionConfigOption[] {
	const modeState = availableModes(session.modeId);
	const configOptions: SessionConfigOption[] = [
		{
			id: "mode",
			name: "Mode",
			description: "Session mode",
			category: "mode",
			type: "select",
			currentValue: modeState.currentModeId,
			options: modeState.availableModes.map((mode) => ({
				value: mode.id,
				name: mode.name,
				description: mode.description,
			})),
		},
		{
			id: "model",
			name: "Model",
			description: "AI model to use",
			category: "model",
			type: "select",
			currentValue: session.modelId ?? "auto",
			options: session.modelCatalog.map((model) => ({
				value: model.modelId,
				name: withMaxModeLabel(
					model.name,
					modelRequiresMaxMode(session.modelCatalog, model.modelId),
				),
				description: modelHoverDescription(model),
			})),
		},
	];
	for (const id of MODEL_PARAMETER_IDS) {
		const option = modelParameterConfigOption(session, id, clientCapabilities);
		if (option) {
			configOptions.push(option);
		}
	}
	return configOptions;
}

function modelParameterConfigOption(
	session: SessionState,
	id: ModelParameterId,
	clientCapabilities: ClientCapabilities | undefined,
): SessionConfigOption | undefined {
	const { modelCatalog, modelId } = session;
	const control = MODEL_CONTROLS[id];
	const parameter = getModelParameter(id, modelCatalog, modelId);
	const currentValue = session[control.value];
	if (!parameter || !currentValue) {
		return undefined;
	}

	const common = {
		id,
		name: parameter.displayName ?? control.name,
		description: control.description,
		category: control.category,
	};
	if (
		isBooleanParameter(parameter) &&
		clientCapabilities?.session?.configOptions?.boolean != null
	) {
		return { ...common, type: "boolean", currentValue: currentValue === "true" };
	}
	return {
		...common,
		type: "select",
		currentValue,
		options: parameter.values.map((option) => ({
			value: option.value,
			name: withMaxModeLabel(
				modelParameterOptionName(id, option),
				parameterValueRequiresMaxMode(modelCatalog, modelId, parameter.id, option.value),
			),
		})),
	};
}

/** The model picker for older ACP clients. */
export function legacySessionModels(session: SessionState): LegacySessionModels {
	return {
		availableModels: session.modelCatalog.map((model) => ({
			modelId: model.modelId,
			name: model.name,
			description: modelHoverDescription(model),
		})),
		currentModelId: session.modelId ?? "auto",
	};
}

function modelHoverDescription(model: CursorModelDescriptor): string {
	return `${model.name} (id: ${model.modelId})`;
}

/** Adds listed models to the session and applies the configured values to them. */
export function updateSessionModels(session: SessionState, listed: CursorModelDescriptor[]): void {
	const modelCatalog = withCliModelParameters(mergeModelCatalogs(listed, session.modelCatalog));
	session.modelCatalog = modelCatalog;
	const named = findSdkModelForCliId(session.configuredModelId ?? "", modelCatalog)?.parameters;
	if (named) {
		// The other values are defaults, or were saved before the ID could be read.
		for (const id of MODEL_PARAMETER_IDS) {
			const { value, configured } = MODEL_CONTROLS[id];
			session[configured] =
				session.requestedSettings?.[value] ?? named[value] ?? session[configured];
		}
	}
	const configuredModelId = resolveModelId(session.configuredModelId, modelCatalog);
	if (configuredModelId) {
		session.configuredModelId = configuredModelId;
		session.modelId = configuredModelId;
	} else if (!modelCatalog.some((model) => model.modelId === session.modelId)) {
		session.modelId = (modelCatalog.find((model) => model.current) ?? modelCatalog[0])?.modelId;
	}
	syncModelParameters(session);
}

/** Applies the configured parameter values to the model, which can select another model ID. */
function syncModelParameters(session: SessionState): void {
	// Replaces a fast value that the model does not offer, before it is applied.
	syncModelParameter(session, "fast");

	let nextModelId = session.modelId;
	for (const id of ["context", "fast", "thinking"] as const) {
		const configured = session[MODEL_CONTROLS[id].configured];
		if (configured) {
			nextModelId =
				applyModelParameter(id, session.modelCatalog, nextModelId, configured) ??
				nextModelId;
		}
	}
	if (nextModelId && nextModelId !== session.modelId) {
		session.modelId = nextModelId;
		session.configuredModelId = nextModelId;
	}
	for (const id of MODEL_PARAMETER_IDS) {
		syncModelParameter(session, id);
	}
}

/** Sets the value in effect. A configured value that the model does not offer is replaced. */
function syncModelParameter(session: SessionState, id: ModelParameterId): void {
	const { value, configured } = MODEL_CONTROLS[id];
	const resolved = resolveModelParameterValue(
		id,
		session.modelCatalog,
		session.modelId,
		session[configured],
	);
	session[value] = resolved;
	if (resolved !== undefined && session[configured]) {
		session[configured] = resolved;
	}
}

/**
 * Selects the model that the user picked. Parameter values that its ID stands for replace
 * earlier choices, because these would change the model again.
 */
export async function selectModel(session: SessionState, requestedId: unknown): Promise<void> {
	const { modelCatalog } = session;
	if (typeof requestedId !== "string" || !isKnownModelId(requestedId, modelCatalog)) {
		throw RequestError.invalidParams(undefined, `Invalid model: ${String(requestedId)}`);
	}

	const modelId = resolveModelId(requestedId, modelCatalog);
	session.modelId = modelId;
	session.configuredModelId = modelId;
	session.requestedSettings = undefined;
	const named = modelParametersFromId(requestedId, modelCatalog);
	for (const id of MODEL_PARAMETER_IDS) {
		const { value, configured } = MODEL_CONTROLS[id];
		session[configured] =
			named[value] ??
			inferModelParameterValue(id, modelCatalog, modelId) ??
			session[configured];
	}
	syncModelParameters(session);
	await persistSessionMeta(session);
}

async function setModelParameter(
	session: SessionState,
	id: ModelParameterId,
	value: string,
): Promise<void> {
	const { configured, label, unsupported } = MODEL_CONTROLS[id];
	requireIdle(session, label);
	const parameter = getModelParameter(id, session.modelCatalog, session.modelId);
	if (!parameter) {
		throw RequestError.invalidParams(undefined, unsupported);
	}
	if (!hasParameterValue(parameter, value)) {
		throw RequestError.invalidParams(undefined, `Invalid ${label}: ${value}`);
	}
	const modelId = applyModelParameter(id, session.modelCatalog, session.modelId, value);
	if (!modelId) {
		throw RequestError.invalidParams(undefined, `No model variant for ${label}: ${value}`);
	}
	session.modelId = modelId;
	session.configuredModelId = modelId;
	session[configured] = value;
	syncModelParameters(session);
	await persistSessionMeta(session);
}

/** The mode stays as it was when the session cannot be saved. */
export async function applySessionMode(
	session: SessionState,
	modeId: SessionModeId,
): Promise<void> {
	const earlierModeId = session.modeId;
	session.modeId = modeId;
	try {
		await persistSessionMeta(session);
	} catch (error) {
		session.modeId = earlierModeId;
		throw error;
	}
}

export async function applyConfigOption(
	session: SessionState,
	configId: string,
	value: string,
): Promise<void> {
	if (configId === "mode") {
		const modeId = normalizeModeId(value);
		if (!modeId) {
			throw RequestError.invalidParams(undefined, `Invalid mode: ${value}`);
		}
		await applySessionMode(session, modeId);
	} else if (configId === "model") {
		requireIdle(session, "model");
		await selectModel(session, value);
	} else {
		const parameterId = MODEL_PARAMETER_IDS.find((id) => id === configId);
		if (!parameterId) {
			throw RequestError.invalidParams(undefined, `Unknown config option: ${configId}`);
		}
		await setModelParameter(session, parameterId, value);
	}
}

function requireIdle(session: SessionState, setting: string): void {
	if (isBusy(session)) {
		throw RequestError.invalidParams(
			undefined,
			`Cannot change ${setting} during an active prompt`,
		);
	}
}

/** Runs changes of the settings of one session one after the other. */
export async function withConfigMutation<T>(
	session: SessionState,
	work: () => Promise<T>,
): Promise<T> {
	const previous = session.configMutationPromise ?? Promise.resolve();
	const current = previous.catch(() => {}).then(work);
	const drain = current.then(
		() => {},
		() => {},
	);
	session.configMutationPromise = drain;

	try {
		return await current;
	} finally {
		if (session.configMutationPromise === drain) {
			session.configMutationPromise = undefined;
		}
	}
}

export function validateInitialConfigOptions(
	options: InitialSessionConfigOption[] | undefined,
): void {
	if (!options?.length) {
		return;
	}
	const seen = new Set<string>();
	for (const option of options) {
		if (!option || typeof option.configId !== "string" || option.configId.length === 0) {
			throw RequestError.invalidParams(
				undefined,
				"Initial config option requires a non-empty configId",
			);
		}
		if (seen.has(option.configId)) {
			throw RequestError.invalidParams(
				{ configId: option.configId },
				`Duplicate initial config option: ${option.configId}`,
			);
		}
		seen.add(option.configId);
	}
}

/**
 * Applies initial `configOptions` in list order, ignoring unknown IDs, mismatched types,
 * and disallowed values as required by ACP `session/options`.
 */
export async function applyInitialConfigOptions(
	session: SessionState,
	options: InitialSessionConfigOption[],
	clientCapabilities: ClientCapabilities | undefined,
): Promise<void> {
	let changed = false;
	for (const entry of options) {
		const currentOptions = buildConfigOptions(session, clientCapabilities);
		const target = currentOptions.find((opt) => opt.id === entry.configId);
		if (!target) {
			continue;
		}
		const isBoolEntry = "type" in entry && entry.type === "boolean";
		if (target.type === "boolean") {
			if (!isBoolEntry || typeof entry.value !== "boolean") {
				continue;
			}
		} else {
			if (isBoolEntry || typeof entry.value !== "string") {
				continue;
			}
			const allowedValues = target.options.flatMap((opt) =>
				"options" in opt ? opt.options.map((nested) => nested.value) : [opt.value],
			);
			if (!allowedValues.includes(entry.value)) {
				continue;
			}
		}
		const value = String(entry.value);
		try {
			await applyConfigOption(session, entry.configId, value);
			changed = true;
		} catch {
			// Per ACP spec, disallowed initial values are ignored instead of failing setup.
		}
	}
	if (changed) {
		await persistSessionMeta(session);
	}
}
