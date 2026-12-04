// The clearance gate (ADR 0001): the only place that retries a provider call,
// the last check before each physical attempt that the run lets it start and
// that what a request was built from may still be sent, and the one place a
// refusal naming minors blocks what the request carried.

import type { Store } from "../core/store.ts";
import { type EngineId, isClean } from "../core/types.ts";
import { refusalKey } from "./call.ts";
import {
	EngineError,
	type EngineErrorKind,
	type EngineProvider,
	type EngineRequest,
	type EngineResult,
	type JsonSchema,
} from "./engine.ts";

/**
 * A refusal reason that names minors. Such a refusal is final and flags the
 * chapters the request carried, so none of them is sent again, under any
 * choice or as context.
 */
export const MINORS_REFUSAL = /\b(minors?|child(ren)?|underage|under-age)\b/i;

/**
 * True when `result` refuses `request` for naming minors: a refusal whose
 * detail or category matches MINORS_REFUSAL, or an `ok` reply to a JSON
 * request that matches it and is not an object with the schema's required
 * keys (a refusal written as plain text, or as JSON of another shape). A
 * reply cut off at the token limit is never one.
 */
export function refusesForMinors(request: EngineRequest, result: EngineResult): boolean {
	if (result.kind === "refusal") {
		return MINORS_REFUSAL.test(`${result.detail} ${result.category ?? ""}`);
	}
	if (result.kind !== "ok" || request.json === null) return false;
	return MINORS_REFUSAL.test(result.text) && !hasRequiredKeys(request.json, result.text);
}

// True when `text` is a JSON object with every top-level key `schema` requires.
function hasRequiredKeys(schema: JsonSchema, text: string): boolean {
	let value: unknown;
	try {
		value = JSON.parse(text);
	} catch {
		return false;
	}
	if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
	const required: unknown[] = Array.isArray(schema.required) ? schema.required : [];
	return required.every((key) => typeof key === "string" && key in value);
}

/**
 * Records that `result` refused `request` for naming minors: blocks its
 * `subjects` and its `refusalKey` (`Store.blockForMinors`). When that write
 * fails, it throws `clearance-changed`, which pauses the run, so no retry in
 * this run sends the refused prompt again. Used by the gate, and by
 * translate for a refusal written as plain text.
 */
export function recordMinorsRefusal(
	store: Store,
	request: EngineRequest,
	result: EngineResult,
): void {
	try {
		store.blockForMinors(request.subjects, refusalKey(request), result.model);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw new EngineError(
			"clearance-changed",
			`A refusal naming minors could not be recorded (${reason}); nothing more is sent in this run`,
			{ engine: result.engine },
			error,
		);
	}
}

/**
 * Awaited by the gate before each physical attempt, retries and fallbacks
 * included, with the attempt's request and signal. The run controller
 * supplies it (`driveStep`): it holds the attempt while the run is paused
 * (a pause pressed while the hook runs included) and lets it go on resume,
 * rejects once the run is stopped, and holds an attempt the live budget
 * cannot cover, priced on the attempt's own model.
 */
export type BeforeAttempt = (request: EngineRequest, signal: AbortSignal) => Promise<void>;

/**
 * Wraps every engine of `engines`. Each call runs through `retrying`, and
 * each attempt first awaits `beforeAttempt` when one is given; its rejection
 * ends the call with nothing sent. Then the attempt rejects with
 * `clearance-changed`, without calling the inner engine, when the store's
 * clearance generation differs from the request's, when its prompt
 * (`refusalKey`) was refused for naming minors before, or when one of its
 * `subjects` has notes that are not clean (a copy of a refused text is
 * flagged without a raise when it was unchecked). These checks and the call
 * to the inner engine happen in one synchronous step after the hook, so a
 * raise while an attempt was held stops it. A result that refuses for minors
 * (`refusesForMinors`) goes through `recordMinorsRefusal` before it is
 * returned unchanged; callers keep their own refusal handling.
 */
export function clearanceGate(
	engines: EngineProvider,
	store: Store,
	baseDelayMs = 500,
	beforeAttempt?: BeforeAttempt,
): EngineProvider {
	return (id) => {
		const availability = engines(id);
		if (availability.kind === "unavailable") return availability;
		const { engine } = availability;
		const stop = (message: string) =>
			new EngineError("clearance-changed", message, { engine: engine.id });
		return {
			kind: "ready",
			engine: {
				id: engine.id,
				complete: (request, signal) =>
					retrying(
						async () => {
							await beforeAttempt?.(request, signal);
							if (store.clearance() !== request.generation) {
								throw stop(store.clearanceReason() ?? "the clearance changed");
							}
							if (store.isRefusedPrompt(refusalKey(request))) {
								throw stop(
									"this exact request was refused before for naming minors and is never sent again",
								);
							}
							const blocked = request.subjects
								.flatMap((range) => store.listNotes(range))
								.find((notes) => !isClean(notes));
							if (blocked) {
								throw stop(
									`raw chapter ${blocked.rawIndex} is blocked, so no request that carries it is sent`,
								);
							}
							const result = await engine.complete(request, signal);
							if (refusesForMinors(request, result)) recordMinorsRefusal(store, request, result);
							return result;
						},
						signal,
						engine.id,
						baseDelayMs,
					),
			},
		};
	};
}

const RETRIED_KINDS = new Set<EngineErrorKind>(["rate-limited", "overloaded", "transient"]);
const MAX_RETRIES = 4;

/**
 * Runs `attempt`, and again after `rate-limited`, `overloaded` and `transient`
 * EngineErrors, up to 4 retries, waiting the provider's `retryAfterMs` when it
 * is at most 60 s, else an exponential backoff from `baseDelayMs` (capped at
 * 8 s). Any other error surfaces at once. `engine` names the engine in the
 * `aborted` error of a cancelled wait.
 */
export async function retrying<T>(
	attempt: () => Promise<T>,
	signal: AbortSignal,
	engine: EngineId,
	baseDelayMs = 500,
): Promise<T> {
	for (let retry = 0; ; retry++) {
		try {
			return await attempt();
		} catch (error) {
			if (!(error instanceof EngineError) || !RETRIED_KINDS.has(error.kind)) throw error;
			if (retry >= MAX_RETRIES) throw error;
			const hinted = error.detail.retryAfterMs;
			const delay =
				hinted !== undefined && hinted <= 60_000
					? hinted
					: Math.min(8000, baseDelayMs * 2 ** retry);
			await sleep(delay, signal, engine);
		}
	}
}

// Waits `ms`, rejecting with an `aborted` EngineError if `signal` fires first.
function sleep(ms: number, signal: AbortSignal, engine: EngineId): Promise<void> {
	return new Promise((resolve, reject) => {
		const aborted = () => {
			clearTimeout(timer);
			reject(new EngineError("aborted", "aborted", { engine }));
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", aborted);
			resolve();
		}, ms);
		if (signal.aborted) aborted();
		else signal.addEventListener("abort", aborted, { once: true });
	});
}
