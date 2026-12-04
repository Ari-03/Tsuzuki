import { describe, expect, test } from "bun:test";
import { type ChapterRange, DEFAULT_CONFIG, type Usage } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor, toEngineError } from "./call.ts";
import { EngineError, type EngineResult } from "./engine.ts";

const usage: Usage = {
	inputUncached: 100,
	cacheRead: 2_000,
	cacheWriteShort: 0,
	cacheWriteLong: 0,
	output: 400,
	reasoning: 50,
};
const billed = {
	engine: "claude-api",
	model: "claude-haiku-5-5",
	usage,
	costUsd: 0.000_23,
	costIsEstimate: false,
} as const;

const ok = { ...billed, kind: "ok", text: '{"names":["Li Ming"]}' } satisfies EngineResult;
const refusal = {
	...billed,
	kind: "refusal",
	category: null,
	detail: "refused",
} satisfies EngineResult;
const truncated = { ...billed, kind: "truncated", text: '{"names":["Li' } satisfies EngineResult;
const results: EngineResult[] = [ok, refusal, truncated];

const isNames = (value: unknown): value is { names: string[] } =>
	typeof value === "object" &&
	value !== null &&
	"names" in value &&
	Array.isArray(value.names) &&
	value.names.every((name) => typeof name === "string");

function kindOf(run: () => unknown): string {
	try {
		run();
	} catch (error) {
		if (error instanceof EngineError) return error.kind;
		throw error;
	}
	return "none";
}

describe("requestFor", () => {
	test("takes model, effort and thinking from the choice and the rest from the parts", () => {
		const noSubjects: ChapterRange[] = [];
		const parts = {
			purpose: "prepass",
			prefix: "p",
			body: "b",
			json: null,
			maxOutputTokens: 2_000,
			cacheTtl: "long",
			generation: 1,
			subjects: noSubjects,
		} as const;
		expect(requestFor(DEFAULT_CONFIG.cheap, parts)).toEqual({
			...parts,
			model: "claude-haiku-5-5",
			effort: "low",
			thinking: "off",
		});
	});
});

describe("ledgerEntry", () => {
	test("copies usage, cost and outcome for ok, refusal and truncated", () => {
		for (const result of results) {
			const entry = ledgerEntry(result, { runId: 3, purpose: "prepass", rawIndex: 12 });
			expect(entry).toMatchObject({
				runId: 3,
				purpose: "prepass",
				rawIndex: 12,
				engine: "claude-api",
				model: "claude-haiku-5-5",
				usage,
				costUsd: 0.000_23,
				costIsEstimate: false,
				outcome: result.kind,
			});
			expect(Number.isNaN(Date.parse(entry.at))).toBe(false);
		}
	});
});

describe("parseJsonReply", () => {
	test("returns the value when the reply is ok, JSON and passes the guard", () => {
		expect(parseJsonReply(ok, isNames)).toEqual({ names: ["Li Ming"] });
	});

	test("throws invalid-request on a non-ok result, bad JSON and a failed guard", () => {
		expect(kindOf(() => parseJsonReply(refusal, isNames))).toBe("invalid-request");
		expect(kindOf(() => parseJsonReply(truncated, isNames))).toBe("invalid-request");
		expect(kindOf(() => parseJsonReply({ ...ok, text: "not json" }, isNames))).toBe(
			"invalid-request",
		);
		expect(kindOf(() => parseJsonReply({ ...ok, text: '{"names":[1]}' }, isNames))).toBe(
			"invalid-request",
		);
	});
});

describe("toEngineError", () => {
	test("passes EngineErrors through and treats unknown throws as transient", () => {
		const original = new EngineError("auth", "x", { engine: "openai-api" });
		expect(toEngineError("openai-api", original)).toBe(original);
		expect(toEngineError("claude-api", new TypeError("boom")).kind).toBe("transient");
		expect(toEngineError("claude-api", "string thrown").kind).toBe("transient");
	});
});
