import { expect, test } from "bun:test";
import { costUsd, isModelId, providerOf } from "./pricing.ts";
import { ZERO_USAGE } from "./types.ts";

test("prices a cached Sonnet chapter", () => {
	const usage = { ...ZERO_USAGE, inputUncached: 4_000, cacheRead: 8_000, output: 5_000 };
	// 4000*2 + 8000*0.10 + 5000*10 = 58,800 per million
	expect(costUsd("claude-sonnet-5-5", usage)).toBeCloseTo(0.0588, 10);
});

test("cache writes use the short and long rates", () => {
	const usage = { ...ZERO_USAGE, cacheWriteShort: 1_000_000, cacheWriteLong: 1_000_000 };
	expect(costUsd("claude-opus-5-5", usage)).toBeCloseTo(13, 10);
	expect(costUsd("gpt-6.2-sol", usage)).toBeCloseTo(7.5, 10);
});

test("batch halves the cost", () => {
	const usage = { ...ZERO_USAGE, inputUncached: 1_000_000, output: 1_000_000 };
	expect(costUsd("gpt-6.2-sol", usage, "batch")).toBeCloseTo(6, 10);
});

test("Haiku switches to long-context rates above 100k prompt tokens", () => {
	const small = { ...ZERO_USAGE, inputUncached: 100_000, output: 1_000 };
	const large = { ...ZERO_USAGE, inputUncached: 100_001, output: 1_000 };
	expect(costUsd("claude-haiku-5-5", small)).toBeCloseTo(0.0105, 10);
	expect(costUsd("claude-haiku-5-5", large)).toBeCloseTo(0.0525005, 10);
});

test("model ids are checked against the table", () => {
	expect(isModelId("claude-sonnet-5-5")).toBe(true);
	expect(isModelId("gpt-4")).toBe(false);
	expect(providerOf("gpt-6-luna")).toBe("openai");
});
