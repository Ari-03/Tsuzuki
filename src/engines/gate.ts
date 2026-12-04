// The clearance gate (ADR 0001): the only place that retries a provider call,
// and the last check before each physical attempt that what a request was
// built from may still be sent.

import type { Store } from "../core/store.ts";
import type { EngineId } from "../core/types.ts";
import { EngineError, type EngineErrorKind, type EngineProvider } from "./engine.ts";

/**
 * Wraps every engine of `engines`. Each call runs through `retrying`, and
 * before each attempt the store's clearance generation is compared with the
 * request's: when they differ the call rejects with `clearance-changed`,
 * naming why the generation moved, and the inner engine is not called. The
 * comparison and the call to the inner engine happen in one synchronous step.
 */
export function clearanceGate(
	engines: EngineProvider,
	store: Store,
	baseDelayMs = 500,
): EngineProvider {
	return (id) => {
		const availability = engines(id);
		if (availability.kind === "unavailable") return availability;
		const { engine } = availability;
		return {
			kind: "ready",
			engine: {
				id: engine.id,
				complete: (request, signal) =>
					retrying(
						() => {
							if (store.clearance() !== request.generation) {
								throw new EngineError(
									"clearance-changed",
									store.clearanceReason() ?? "the clearance changed",
									{ engine: engine.id },
								);
							}
							return engine.complete(request, signal);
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
