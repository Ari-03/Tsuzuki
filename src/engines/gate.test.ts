import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { Store } from "../core/store.ts";
import type { ChapterNotes, Purpose } from "../core/types.ts";
import { openStore } from "../store/index.ts";
import { EngineError, type EngineErrorKind, type EngineProvider } from "./engine.ts";
import { createFakeEngine, type FakeEngine, type FakeReply } from "./fake.ts";
import { clearanceGate } from "./gate.ts";

let store: Store;
beforeEach(() => {
	store = openStore(":memory:");
});
afterEach(() => store.close());

const notes = (rawIndex: number, minorsInSexualContent: boolean): ChapterNotes => ({
	rawIndex,
	summary: "s",
	terms: [],
	contentFlags: { sexualContent: "none", minorsInSexualContent, checkRefused: false },
	model: "claude-haiku-5-5",
	generation: store.clearance(),
	promptHash: null,
});

const request = (purpose: Purpose = "translate") => ({
	purpose,
	model: "claude-sonnet-5-5" as const,
	effort: "medium" as const,
	thinking: "adaptive" as const,
	prefix: "prefix",
	body: "body",
	json: null,
	maxOutputTokens: 100,
	cacheTtl: "short" as const,
	generation: store.clearance(),
	subjects: [{ from: 1, to: 1 }],
});

// The gated engine over one fake, with no backoff.
function gated(fake: FakeEngine) {
	const provider: EngineProvider = (id) =>
		id === fake.id
			? { kind: "ready", engine: fake }
			: { kind: "unavailable", id, reason: "no fake" };
	const availability = clearanceGate(provider, store, 0)(fake.id);
	if (availability.kind !== "ready") throw new Error(availability.reason);
	return availability.engine;
}

const fail = (kind: EngineErrorKind): FakeReply => ({
	kind: "error",
	error: new EngineError(kind, kind, { engine: "claude-api" }),
});

const rejection = (promise: Promise<unknown>) => promise.catch((caught: unknown) => caught);

describe("clearanceGate", () => {
	test("a request whose stamp differs from the counter is rejected and never reaches the engine", async () => {
		const fake = createFakeEngine();
		const stale = { ...request(), generation: store.clearance() - 1 };
		const error = await rejection(gated(fake).complete(stale, new AbortController().signal));
		expect(error).toBeInstanceOf(EngineError);
		if (error instanceof EngineError) expect(error.kind).toBe("clearance-changed");
		expect(fake.calls).toHaveLength(0);
	});

	test("A18: a flag saved during a failed attempt stops the retry, naming the chapter", async () => {
		store.saveNotes(notes(212, false));
		const fake = createFakeEngine({
			respond: (_request, call) => {
				if (call === 0) {
					store.saveNotes(notes(212, true));
					return fail("transient");
				}
				return { kind: "ok", text: "sent after the flag" };
			},
		});
		const error = await rejection(gated(fake).complete(request(), new AbortController().signal));
		expect(error).toBeInstanceOf(EngineError);
		if (!(error instanceof EngineError)) return;
		expect(error.kind).toBe("clearance-changed");
		expect(error.message).toBe("raw chapter 212 was flagged for sexual content involving minors");
		expect(fake.calls).toHaveLength(1);
	});

	test("slow-down and transient errors are retried for translate like any purpose, up to 4 times", async () => {
		for (const kind of ["transient", "rate-limited", "overloaded"] as const) {
			for (const purpose of ["translate", "learn"] as const) {
				const recovers = createFakeEngine({
					respond: (_request, call) => (call < 2 ? fail(kind) : { kind: "ok", text: "ok" }),
				});
				const result = await gated(recovers).complete(
					request(purpose),
					new AbortController().signal,
				);
				expect(result.kind).toBe("ok");
				expect(recovers.calls).toHaveLength(3);

				const never = createFakeEngine({ respond: () => fail(kind) });
				const error = await rejection(
					gated(never).complete(request(purpose), new AbortController().signal),
				);
				expect(error).toBeInstanceOf(EngineError);
				if (error instanceof EngineError) expect(error.kind).toBe(kind);
				expect(never.calls).toHaveLength(5);
			}
		}
	});

	test("other errors surface on the first attempt", async () => {
		const fake = createFakeEngine({ respond: () => fail("credit-exhausted") });
		const error = await rejection(gated(fake).complete(request(), new AbortController().signal));
		expect(error).toBeInstanceOf(EngineError);
		if (error instanceof EngineError) expect(error.kind).toBe("credit-exhausted");
		expect(fake.calls).toHaveLength(1);
	});
});
