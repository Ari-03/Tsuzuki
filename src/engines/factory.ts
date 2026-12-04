// The real engine factory. No command assumes a provider exists: each engine
// is either ready or unavailable with a reason the CLI can show.

import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { EngineId } from "../core/types.ts";
import { createClaudeApiEngine } from "./claude-api.ts";
import type { EngineAvailability } from "./engine.ts";
import { createOpenAiApiEngine } from "./openai-api.ts";

/**
 * Builds the engine for `id`. `claude-api` uses the SDK's own credential
 * lookup (ANTHROPIC_API_KEY, then an `ant auth login` profile), which reads
 * the process environment and resolves lazily, so a missing credential shows
 * up as an `auth` error on the first call. `env` decides `openai-api`.
 */
export function createEngine(
	id: EngineId,
	env: Record<string, string | undefined> = process.env,
): EngineAvailability {
	switch (id) {
		case "claude-api":
			try {
				return { kind: "ready", engine: createClaudeApiEngine(new Anthropic({ maxRetries: 4 })) };
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return { kind: "unavailable", id, reason };
			}
		case "openai-api": {
			const apiKey = env.OPENAI_API_KEY;
			if (!apiKey) return { kind: "unavailable", id, reason: "OPENAI_API_KEY is not set" };
			return {
				kind: "ready",
				engine: createOpenAiApiEngine(new OpenAI({ apiKey, maxRetries: 4 })),
			};
		}
		case "claude-plan":
			return { kind: "unavailable", id, reason: "not implemented in v1" };
	}
}
