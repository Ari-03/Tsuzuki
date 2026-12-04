// The one price table and the one place tokens become dollars.
// Contract file: only the architect changes it. To update prices, edit
// PRICES and PRICES_AS_OF; nothing else in the codebase holds a price.

import type { Usage } from "./types.ts";

/** Date the prices below were checked against the providers' pricing pages. */
export const PRICES_AS_OF = "2026-12-03";

/** Batch requests cost half on both providers. Batch itself is deferred; the multiplier is not. */
export const BATCH_MULTIPLIER = 0.5;

/** USD per million tokens for one model. */
type ModelPrice = {
	provider: "anthropic" | "openai";
	input: number;
	output: number;
	cacheRead: number;
	/** 5-minute write on Anthropic, 30-minute write on OpenAI. */
	cacheWriteShort: number;
	/** 1-hour write on Anthropic, 12-hour write on OpenAI. */
	cacheWriteLong: number;
	/** Higher rates once the whole prompt exceeds `aboveInputTokens`. */
	longContext?: { aboveInputTokens: number; input: number; output: number };
};

// Values marked "derived" are not in docs/BRIEF.md. They follow the provider's
// usual multipliers (Anthropic: 1.25x and 2x input; OpenAI: 1.25x and 2.5x input).
export const PRICES = {
	"claude-opus-5-5": {
		provider: "anthropic",
		input: 4,
		output: 20,
		cacheRead: 0.2,
		cacheWriteShort: 5,
		cacheWriteLong: 8,
	},
	"claude-sonnet-5-5": {
		provider: "anthropic",
		input: 2,
		output: 10,
		cacheRead: 0.1,
		cacheWriteShort: 2.5, // derived
		cacheWriteLong: 4,
	},
	"claude-haiku-5-5": {
		provider: "anthropic",
		input: 0.1,
		output: 0.5,
		cacheRead: 0.01,
		cacheWriteShort: 0.125, // derived
		cacheWriteLong: 0.2, // derived
		longContext: { aboveInputTokens: 100_000, input: 0.5, output: 2.5 },
	},
	"gpt-6.2-sol": {
		provider: "openai",
		input: 2,
		output: 10,
		cacheRead: 0.1,
		cacheWriteShort: 2.5,
		cacheWriteLong: 5,
	},
	"gpt-6-luna": {
		provider: "openai",
		input: 0.1,
		output: 0.5,
		cacheRead: 0.01,
		cacheWriteShort: 0.125, // derived
		cacheWriteLong: 0.25, // derived
	},
} satisfies Record<string, ModelPrice>;

/** Models with a known price. A model outside this table cannot be run. */
export type ModelId = keyof typeof PRICES;

/** Narrows a string from config or a flag to a priced model. */
export function isModelId(model: string): model is ModelId {
	return Object.hasOwn(PRICES, model);
}

/** Which provider serves a model. Engines use it to reject a model they cannot run. */
export function providerOf(model: ModelId): ModelPrice["provider"] {
	return PRICES[model].provider;
}

/**
 * Dollars for one response. Pass the usage the adapter mapped from the
 * provider's own numbers. Above a model's long-context threshold the cache
 * rates scale by the same factor as the input rate (an assumption; no prompt
 * in this tool should get there).
 */
export function costUsd(model: ModelId, usage: Usage, tier: "standard" | "batch" = "standard") {
	const price: ModelPrice = PRICES[model];
	const promptTokens =
		usage.inputUncached + usage.cacheRead + usage.cacheWriteShort + usage.cacheWriteLong;
	const long =
		price.longContext && promptTokens > price.longContext.aboveInputTokens
			? price.longContext
			: null;
	const inputRate = long ? long.input : price.input;
	const outputRate = long ? long.output : price.output;
	const cacheScale = inputRate / price.input;
	const dollarsPerMillion =
		usage.inputUncached * inputRate +
		usage.cacheRead * price.cacheRead * cacheScale +
		usage.cacheWriteShort * price.cacheWriteShort * cacheScale +
		usage.cacheWriteLong * price.cacheWriteLong * cacheScale +
		usage.output * outputRate;
	return (dollarsPerMillion / 1_000_000) * (tier === "batch" ? BATCH_MULTIPLIER : 1);
}
