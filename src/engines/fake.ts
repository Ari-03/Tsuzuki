// A scripted Engine for tests. It needs no network and no keys. Contract file:
// only the architect changes it.

import { costUsd } from "../core/pricing.ts";
import { type EngineId, type Usage, ZERO_USAGE } from "../core/types.ts";
import { type Engine, EngineError, type EngineRequest, type EngineResult } from "./engine.ts";

/** What a test wants the fake to do for one call. */
export type FakeReply =
	| { kind: "ok"; text: string }
	| { kind: "refusal"; category?: string }
	| { kind: "truncated"; text: string }
	| { kind: "error"; error: EngineError };

export type FakeEngineOptions = {
	id?: EngineId;
	/** Decides the reply for each call. `call` counts from 0. Default: `ok` with "ok" (or "{}" for JSON). */
	respond?: (request: EngineRequest, call: number) => FakeReply;
	/** Time each call takes. Lets tests exercise pause, stop and concurrency. */
	delayMs?: number;
};

/** A fake engine plus what it has seen so far. */
export type FakeEngine = Engine & {
	readonly calls: EngineRequest[];
	/** Calls that have started and not yet settled. */
	inFlight(): number;
};

/** Rough token count: one token per two characters, which is close enough for CJK-heavy tests. */
export function fakeTokens(text: string): number {
	return Math.ceil(text.length / 2);
}

/**
 * Builds a fake engine. Usage is computed from text lengths: the first call
 * with a given prefix writes it to the "cache" and later calls read it, so
 * cost and cache accounting can be tested end to end.
 */
export function createFakeEngine(options: FakeEngineOptions = {}): FakeEngine {
	const id = options.id ?? "claude-api";
	const calls: EngineRequest[] = [];
	const cachedPrefixes = new Set<string>();
	let running = 0;

	const usageFor = (request: EngineRequest, outputText: string): Usage => {
		const prefixTokens = fakeTokens(request.prefix);
		const cacheKey = `${request.model}\n${request.prefix}`;
		const hit = cachedPrefixes.has(cacheKey);
		if (prefixTokens > 0) cachedPrefixes.add(cacheKey);
		return {
			...ZERO_USAGE,
			inputUncached: fakeTokens(request.body),
			cacheRead: hit ? prefixTokens : 0,
			cacheWriteShort: !hit && request.cacheTtl === "short" ? prefixTokens : 0,
			cacheWriteLong: !hit && request.cacheTtl === "long" ? prefixTokens : 0,
			output: fakeTokens(outputText),
		};
	};

	const aborted = () => new EngineError("aborted", "aborted", { engine: id });

	const wait = (ms: number, signal: AbortSignal) =>
		new Promise<void>((resolve, reject) => {
			const timer = setTimeout(() => {
				signal.removeEventListener("abort", onAbort);
				resolve();
			}, ms);
			const onAbort = () => {
				clearTimeout(timer);
				reject(aborted());
			};
			signal.addEventListener("abort", onAbort, { once: true });
		});

	return {
		id,
		calls,
		inFlight: () => running,
		async complete(request, signal): Promise<EngineResult> {
			const call = calls.length;
			calls.push(request);
			running += 1;
			try {
				if (signal.aborted) throw aborted();
				if (options.delayMs) await wait(options.delayMs, signal);
				const reply = options.respond?.(request, call) ?? {
					kind: "ok",
					text: request.json ? "{}" : "ok",
				};
				if (reply.kind === "error") throw reply.error;
				const text = reply.kind === "refusal" ? "" : reply.text;
				const usage = usageFor(request, text);
				const billed = {
					engine: id,
					model: request.model,
					usage,
					costUsd: costUsd(request.model, usage),
					costIsEstimate: id === "claude-plan",
				};
				if (reply.kind === "refusal") {
					return {
						...billed,
						kind: "refusal",
						category: reply.category ?? null,
						detail: "refused",
					};
				}
				return { ...billed, kind: reply.kind, text };
			} finally {
				running -= 1;
			}
		},
	};
}
