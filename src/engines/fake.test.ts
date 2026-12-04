import { expect, test } from "bun:test";
import { EngineError, type EngineRequest, pausesRun } from "./engine.ts";
import { createFakeEngine } from "./fake.ts";

const request: EngineRequest = {
	purpose: "translate",
	model: "claude-sonnet-5-5",
	effort: "medium",
	thinking: "adaptive",
	prefix: "style guide ".repeat(100),
	body: "第一章\n\n他拔出了剑。",
	json: null,
	maxOutputTokens: 1_000,
	cacheTtl: "short",
	generation: 1,
	subjects: [],
};

test("the first call writes the prefix to the cache and the next reads it", async () => {
	const engine = createFakeEngine({ respond: () => ({ kind: "ok", text: "He drew his sword." }) });
	const signal = new AbortController().signal;
	const first = await engine.complete(request, signal);
	const second = await engine.complete(request, signal);
	expect(first.usage.cacheWriteShort).toBe(600);
	expect(second.usage.cacheRead).toBe(600);
	expect(second.costUsd).toBeLessThan(first.costUsd);
	expect(engine.calls).toHaveLength(2);
});

test("refusals are results and scripted errors are thrown", async () => {
	const error = new EngineError("credit-exhausted", "Your credit balance is too low", {
		engine: "claude-api",
		status: 400,
	});
	const engine = createFakeEngine({
		respond: (_request, call) => (call === 0 ? { kind: "refusal" } : { kind: "error", error }),
	});
	const signal = new AbortController().signal;
	expect((await engine.complete(request, signal)).kind).toBe("refusal");
	expect(engine.complete(request, signal)).rejects.toBe(error);
	expect(pausesRun(error)).toBe(true);
});

test("aborting an in-flight call rejects with kind aborted", async () => {
	const engine = createFakeEngine({ delayMs: 1_000 });
	const controller = new AbortController();
	const pending = engine.complete(request, controller.signal);
	expect(engine.inFlight()).toBe(1);
	controller.abort();
	const error = await pending.catch((caught: unknown) => caught);
	expect(error).toBeInstanceOf(EngineError);
	expect(error instanceof EngineError && error.kind).toBe("aborted");
	expect(engine.inFlight()).toBe(0);
});
