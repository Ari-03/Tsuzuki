// The real engine factory. No command assumes a provider exists: each engine
// is either ready or unavailable with a reason the CLI can show.

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { EngineId } from "../core/types.ts";
import { createClaudeApiEngine } from "./claude-api.ts";
import {
	type Engine,
	type EngineAvailability,
	EngineError,
	type EngineErrorKind,
} from "./engine.ts";
import { createOpenAiApiEngine } from "./openai-api.ts";

/**
 * Builds the engine for `id`. `claude-api` uses the SDK's own credential
 * lookup (ANTHROPIC_API_KEY, then an `ant auth login` profile), which reads
 * the process environment and resolves lazily, so a missing credential shows
 * up as an `auth` error on the first call. `env` decides `openai-api`.
 * SDK retries are off: both SDKs retry every 429, which would hide a quota
 * error behind several requests. `withRetries` retries only slow-down and
 * transient kinds.
 */
export function createEngine(
	id: EngineId,
	env: Record<string, string | undefined> = process.env,
): EngineAvailability {
	switch (id) {
		case "claude-api":
			try {
				const client = new Anthropic({ maxRetries: 0 });
				return { kind: "ready", engine: withRetries(createClaudeApiEngine(client)) };
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return { kind: "unavailable", id, reason };
			}
		case "openai-api": {
			const apiKey = env.OPENAI_API_KEY;
			if (!apiKey) return { kind: "unavailable", id, reason: "OPENAI_API_KEY is not set" };
			const client = new OpenAI({ apiKey, maxRetries: 0 });
			return { kind: "ready", engine: withRetries(createOpenAiApiEngine(client)) };
		}
		case "claude-plan":
			return { kind: "unavailable", id, reason: "not implemented in v1" };
	}
}

const RETRIED_KINDS = new Set<EngineErrorKind>(["rate-limited", "overloaded", "transient"]);
const MAX_RETRIES = 4;

/**
 * Retries `rate-limited`, `overloaded` and `transient` failures up to 4 times,
 * waiting the provider's `retryAfterMs` when it is at most 60 s, else an
 * exponential backoff from `baseDelayMs` (capped at 8 s). Every other kind, including credit, spend-limit and auth errors,
 * surfaces on the first response.
 */
export function withRetries(engine: Engine, baseDelayMs = 500): Engine {
	return {
		id: engine.id,
		async complete(request, signal) {
			for (let attempt = 0; ; attempt++) {
				try {
					return await engine.complete(request, signal);
				} catch (error) {
					if (!(error instanceof EngineError) || !RETRIED_KINDS.has(error.kind)) throw error;
					if (attempt >= MAX_RETRIES) throw error;
					const hinted = error.detail.retryAfterMs;
					const delay =
						hinted !== undefined && hinted <= 60_000
							? hinted
							: Math.min(8000, baseDelayMs * 2 ** attempt);
					await sleep(delay, signal, engine.id);
				}
			}
		},
	};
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
