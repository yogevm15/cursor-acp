import { describe, expect, it } from "vitest";
import {
	addTokenCounts,
	estimateContextTokens,
	measuredUsageFromEvent,
	toAcpUsage,
	unreportedTokenCounts,
} from "../context-usage.js";

const counts = {
	inputTokens: 30_000,
	outputTokens: 300,
	cacheReadTokens: 20_000,
	cacheWriteTokens: 1_000,
};

describe("context usage", () => {
	it("reads usage events and ignores other events", () => {
		expect(measuredUsageFromEvent({ type: "usage", usage: counts, model_calls: 3 })).toEqual({
			counts,
			turnModelCalls: 3,
		});
		expect(
			measuredUsageFromEvent({
				type: "usage",
				usage: { ...counts, reasoningTokens: 50 },
				context_tokens: 30_300,
				model: "gpt-5.2",
			}),
		).toEqual({
			counts: { ...counts, reasoningTokens: 50 },
			contextTokens: 30_300,
			model: "gpt-5.2",
		});
		expect(
			measuredUsageFromEvent({ type: "usage", usage: { inputTokens: 1 } }),
		).toBeUndefined();
		expect(measuredUsageFromEvent({ type: "assistant" })).toBeUndefined();
	});

	it("uses exact input and output for a single model call", () => {
		expect(estimateContextTokens(counts, 1, 12_000)).toBe(30_300);
	});

	it("estimates the last call of a multi-call turn from the previous context", () => {
		// Calls of 9k, 10k, and 11k input tokens after a 9k context.
		expect(estimateContextTokens(counts, 3, 9_000)).toBe(11_100);
		expect(estimateContextTokens(counts, 3)).toBe(10_100);
	});

	it("maps SDK counts to ACP usage, whose total is input plus output", () => {
		expect(toAcpUsage({ ...counts, reasoningTokens: 50 })).toEqual({
			totalTokens: 30_300,
			inputTokens: 30_000,
			outputTokens: 300,
			cachedReadTokens: 20_000,
			cachedWriteTokens: 1_000,
			thoughtTokens: 50,
		});
	});

	it("adds counts", () => {
		expect(addTokenCounts(undefined, counts)).toEqual(counts);
		expect(addTokenCounts(counts, { ...counts, reasoningTokens: 50 })).toEqual({
			inputTokens: 60_000,
			outputTokens: 600,
			cacheReadTokens: 40_000,
			cacheWriteTokens: 2_000,
			reasoningTokens: 50,
		});
	});

	it("finds what a turn used beyond its reported calls", () => {
		const call = {
			inputTokens: 10_000,
			outputTokens: 100,
			cacheReadTokens: 0,
			cacheWriteTokens: 1_000,
			reasoningTokens: 20,
		};
		const rest = {
			inputTokens: 20_000,
			outputTokens: 200,
			cacheReadTokens: 20_000,
			cacheWriteTokens: 0,
		};
		expect(unreportedTokenCounts(counts, call)).toEqual(rest);
		expect(unreportedTokenCounts({ ...counts, reasoningTokens: 50 }, call)).toEqual({
			...rest,
			reasoningTokens: 30,
		});
		expect(unreportedTokenCounts(counts, counts)).toBeUndefined();
		// The calls do not fit into the total.
		expect(unreportedTokenCounts(call, counts)).toBeUndefined();
	});
});
