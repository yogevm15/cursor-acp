/** The model catalog, independent of the runner that lists it. */

export interface ModelParameterOption {
	value: string;
	displayName?: string;
}

export interface ModelParameterDescriptor {
	id: string;
	displayName?: string;
	values: ModelParameterOption[];
}

export interface ModelVariantDescriptor {
	modelId?: string;
	params: Array<{ id: string; value: string }>;
	isDefault?: boolean;
	isMaxMode?: boolean;
}

export interface CursorModelDescriptor {
	modelId: string;
	name: string;
	/** Other IDs that select this model. */
	aliases?: string[];
	current?: boolean;
	parameters?: ModelParameterDescriptor[];
	variants?: ModelVariantDescriptor[];
}
