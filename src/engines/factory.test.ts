import { describe, expect, test } from "bun:test";
import { ZERO_USAGE } from "../core/types.ts";
import { type Engine, EngineError } from "./engine.ts";
import { createEngine, withRetries } from "./factory.ts";

describe("createEngine", () => {
	test("openai-api is unavailable without OPENAI_API_KEY", () => {
		expect(createEngine("openai-api", {})).toEqual({
			kind: "unavailable",
			id: "openai-api",
			reason: "OPENAI_API_KEY is not set",
		});
		expect(createEngine("openai-api", { OPENAI_API_KEY: "" }).kind).toBe("unavailable");
	});

	test("openai-api is ready with OPENAI_API_KEY", () => {
		const availability = createEngine("openai-api", { OPENAI_API_KEY: "sk-test" });
		expect(availability.kind).toBe("ready");
		if (availability.kind === "ready") expect(availability.engine.id).toBe("openai-api");
	});

	test("claude-plan is unavailable in v1", () => {
		expect(createEngine("claude-plan", {})).toEqual({
			kind: "unavailable",
			id: "claude-plan",
			reason: "not implemented in v1",
		});
	});

	test("claude-api builds without touching the network", () => {
		const availability = createEngine("claude-api", {});
		if (availability.kind === "ready") expect(availability.engine.id).toBe("claude-api");
		else expect(availability.reason).not.toBe("");
	});
});

describe("retries", () => {
	const request = {
		purpose: "translate",
		model: "gpt-6.2-sol",
		effort: "low",
		thinking: "adaptive",
		prefix: "",
		body: "hi",
		json: null,
		maxOutputTokens: 100,
		cacheTtl: "short",
	} as const;

	test("a 429 insufficient_quota surfaces after one request", async () => {
		const original = globalThis.fetch;
		let requests = 0;
		globalThis.fetch = Object.assign(
			async () => {
				requests++;
				return Response.json(
					{ error: { message: "quota", type: "insufficient_quota", code: "insufficient_quota" } },
					{ status: 429 },
				);
			},
			{ preconnect: original.preconnect },
		);
		try {
			const availability = createEngine("openai-api", { OPENAI_API_KEY: "sk-test" });
			if (availability.kind !== "ready") throw new Error(availability.reason);
			const error = await availability.engine
				.complete(request, new AbortController().signal)
				.catch((caught: unknown) => caught);
			expect(error).toBeInstanceOf(EngineError);
			if (error instanceof EngineError) expect(error.kind).toBe("credit-exhausted");
			expect(requests).toBe(1);
		} finally {
			globalThis.fetch = original;
		}
	});

	test("transient failures are retried, then the answer comes back", async () => {
		let calls = 0;
		const engine: Engine = {
			id: "openai-api",
			async complete() {
				calls++;
				if (calls < 3) throw new EngineError("overloaded", "busy", { engine: "openai-api" });
				return {
					kind: "ok",
					text: "ok",
					engine: "openai-api",
					model: "gpt-6.2-sol",
					usage: ZERO_USAGE,
					costUsd: 0,
					costIsEstimate: false,
				};
			},
		};
		const result = await withRetries(engine, 0).complete(request, new AbortController().signal);
		expect(result.kind).toBe("ok");
		expect(calls).toBe(3);
	});
});
