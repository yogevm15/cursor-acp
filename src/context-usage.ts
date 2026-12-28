import type { Usage } from "@agentclientprotocol/sdk/unstable";
import type { TokenUsage } from "@cursor/sdk";
import type { CursorStreamEvent } from "./cursor-runner.js";
import { isObject } from "./utils.js";

/**
 * Token counts of the SDK. Cached tokens are a part of `inputTokens`, and reasoning tokens
 * of `outputTokens`: the SDK adds only these two up to its total.
 */
export type TokenCounts = Omit<TokenUsage, "totalTokens">;

/** Tokens that a run has used and that no earlier event has counted. */
export interface MeasuredUsage {
	counts: TokenCounts;
	/** The model of the call, when the counts are of one call and the model is known. */
	model?: string;
	/** Tokens in context after the call, when the counts are of one call. */
	contextTokens?: number;
	/** The number of calls, when the backend only gave the counts of the whole turn. */
	turnModelCalls?: number;
}

function isTokenCount(value: unknown): value is number {
	return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/** Reads a runner `usage` event. */
export function measuredUsageFromEvent(event: CursorStreamEvent): MeasuredUsage | undefined {
	if (event.type !== "usage" || !isObject(event.usage)) {
		return undefined;
	}
	const { inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, reasoningTokens } =
		event.usage;
	if (
		!isTokenCount(inputTokens) ||
		!isTokenCount(outputTokens) ||
		!isTokenCount(cacheReadTokens) ||
		!isTokenCount(cacheWriteTokens)
	) {
		return undefined;
	}
	return {
		counts: {
			inputTokens,
			outputTokens,
			cacheReadTokens,
			cacheWriteTokens,
			...(isTokenCount(reasoningTokens) ? { reasoningTokens } : {}),
		},
		...(typeof event.model === "string" ? { model: event.model } : {}),
		...(isTokenCount(event.context_tokens) ? { contextTokens: event.context_tokens } : {}),
		...(isTokenCount(event.model_calls) ? { turnModelCalls: event.model_calls } : {}),
	};
}

/**
 * Estimates the tokens in context after a turn of which only the total is known. The first
 * call starts from the earlier context, and the context grows evenly from call to call.
 */
export function estimateContextTokens(
	{ inputTokens, outputTokens }: TokenCounts,
	modelCalls: number,
	previousContextTokens?: number,
): number {
	const averageInput = inputTokens / modelCalls;
	const firstInput = previousContextTokens ?? averageInput;
	const lastInput = Math.min(inputTokens, Math.max(averageInput, 2 * averageInput - firstInput));
	return Math.round(lastInput + outputTokens / modelCalls);
}

export function addTokenCounts(left: TokenCounts | undefined, right: TokenCounts): TokenCounts {
	if (!left) {
		return right;
	}
	const reasoningTokens = (left.reasoningTokens ?? 0) + (right.reasoningTokens ?? 0);
	return {
		inputTokens: left.inputTokens + right.inputTokens,
		outputTokens: left.outputTokens + right.outputTokens,
		cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
		cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
		...(reasoningTokens > 0 ? { reasoningTokens } : {}),
	};
}

/**
 * What a turn used beyond the calls that were reported one by one. `undefined` when that is
 * nothing, or when the calls do not fit into the total, so that no wrong count goes out.
 */
export function unreportedTokenCounts(
	turn: TokenCounts,
	reported: TokenCounts,
): TokenCounts | undefined {
	const rest: TokenCounts = {
		inputTokens: turn.inputTokens - reported.inputTokens,
		outputTokens: turn.outputTokens - reported.outputTokens,
		cacheReadTokens: turn.cacheReadTokens - reported.cacheReadTokens,
		cacheWriteTokens: turn.cacheWriteTokens - reported.cacheWriteTokens,
		...(turn.reasoningTokens !== undefined
			? { reasoningTokens: turn.reasoningTokens - (reported.reasoningTokens ?? 0) }
			: {}),
	};
	const fits = Object.values(rest).every((count) => count >= 0);
	return fits && rest.inputTokens + rest.outputTokens > 0 ? rest : undefined;
}

export function toAcpUsage(counts: TokenCounts): Usage {
	return {
		totalTokens: counts.inputTokens + counts.outputTokens,
		inputTokens: counts.inputTokens,
		outputTokens: counts.outputTokens,
		cachedReadTokens: counts.cacheReadTokens,
		cachedWriteTokens: counts.cacheWriteTokens,
		...(counts.reasoningTokens !== undefined ? { thoughtTokens: counts.reasoningTokens } : {}),
	};
}
