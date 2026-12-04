// The real engine factory. No command assumes a provider exists: each engine
// is either ready or unavailable with a reason the CLI can show.

import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { EngineId, Purpose } from "../core/types.ts";
import { createClaudeApiEngine } from "./claude-api.ts";
import {
	type Engine,
	type EngineAvailability,
	EngineError,
	type EngineErrorKind,
	type EngineRequest,
	type JsonSchema,
} from "./engine.ts";
import { createFakeEngine, type FakeReply } from "./fake.ts";
import { createOpenAiApiEngine } from "./openai-api.ts";

type Env = Record<string, string | undefined>;

/**
 * Builds the engine for `id` from `env`. `claude-api` is unavailable without
 * ANTHROPIC_API_KEY or an `ant auth login` profile; a profile's tokens are
 * still resolved lazily by the SDK, so a broken one shows up as an `auth`
 * error on the first call. `openai-api` needs OPENAI_API_KEY.
 * SDK retries are off: both SDKs retry every 429, which would hide a quota
 * error behind several requests. `withRetries` retries only slow-down and
 * transient kinds, and leaves translate and eval calls to their worker.
 *
 * `TSUZUKI_ENGINE=fake` serves the made-up engine from `fakeEngine` for every
 * id instead, so the CLI can be tried with no keys. `warn` prints its notice.
 */
export function createEngine(
	id: EngineId,
	env: Env = process.env,
	warn: (text: string) => void = (text) => process.stderr.write(text),
): EngineAvailability {
	if (env.TSUZUKI_ENGINE === "fake") return { kind: "ready", engine: fakeEngine(id, warn) };
	switch (id) {
		case "claude-api": {
			const apiKey = env.ANTHROPIC_API_KEY;
			if (!apiKey && !hasAntProfile(env)) {
				return {
					kind: "unavailable",
					id,
					reason: "no ANTHROPIC_API_KEY and no ant auth login profile",
				};
			}
			try {
				// Without a key the SDK falls back to the profile.
				const client = new Anthropic({ ...(apiKey && { apiKey }), maxRetries: 0 });
				return { kind: "ready", engine: withRetries(createClaudeApiEngine(client)) };
			} catch (error) {
				const reason = error instanceof Error ? error.message : String(error);
				return { kind: "unavailable", id, reason };
			}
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

/**
 * True when an `ant auth login` profile exists: ANTHROPIC_PROFILE is set, or
 * the SDK's config folder (ANTHROPIC_CONFIG_DIR, else
 * $XDG_CONFIG_HOME/anthropic, else ~/.config/anthropic) has a file under
 * `configs/`. Mirrors the SDK's lookup on macOS and Linux.
 */
export function hasAntProfile(env: Env = process.env): boolean {
	if (env.ANTHROPIC_PROFILE) return true;
	const root =
		env.ANTHROPIC_CONFIG_DIR ??
		(env.XDG_CONFIG_HOME ? join(env.XDG_CONFIG_HOME, "anthropic") : null) ??
		(env.HOME ? join(env.HOME, ".config", "anthropic") : null);
	const configs = root ? join(root, "configs") : null;
	return configs !== null && existsSync(configs) && readdirSync(configs).length > 0;
}

/** Printed once per process (one CLI command) when TSUZUKI_ENGINE=fake. */
export const FAKE_ENGINE_WARNING =
	"FAKE ENGINE - no real translation. TSUZUKI_ENGINE=fake is set: nothing is sent to any provider, " +
	"every reply is made up and every cost is $0. Content checks are made up too, so use a throwaway " +
	"novel folder, never one you will translate for real.\n";

/** Plain-text reply of the fake engine, e.g. a chapter's "translation". */
export const FAKE_TEXT = "FAKE ENGINE - no real translation.";

const fakes = new Map<EngineId, Engine>();
let warnedFake = false;

/**
 * One fake engine per id for the whole process, so its simulated prompt cache
 * carries across calls. JSON requests get the simplest value that matches the
 * schema, text requests get FAKE_TEXT, and every cost is reported as $0.
 */
function fakeEngine(id: EngineId, warn: (text: string) => void): Engine {
	if (!warnedFake) {
		warnedFake = true;
		warn(FAKE_ENGINE_WARNING);
	}
	const known = fakes.get(id);
	if (known) return known;
	const fake = createFakeEngine({ id, respond: fakeReply });
	const engine: Engine = {
		id,
		complete: async (request, signal) => ({
			...(await fake.complete(request, signal)),
			costUsd: 0,
		}),
	};
	fakes.set(id, engine);
	return engine;
}

function fakeReply(request: EngineRequest): FakeReply {
	const text = request.json ? JSON.stringify(sampleOf(request.json)) : FAKE_TEXT;
	return { kind: "ok", text };
}

const isSchema = (value: unknown): value is JsonSchema =>
	typeof value === "object" && value !== null && !Array.isArray(value);

// The simplest value matching `schema`: first enum value, empty arrays, "FAKE"
// strings, the minimum (else 1, the lowest judge score) for numbers, and false.
// False means a fake content check flags nothing.
function sampleOf(schema: JsonSchema): unknown {
	if (Array.isArray(schema.enum)) return schema.enum[0];
	switch (schema.type) {
		case "object": {
			const properties = isSchema(schema.properties) ? schema.properties : {};
			return Object.fromEntries(
				Object.entries(properties).map(([key, value]) => [
					key,
					isSchema(value) ? sampleOf(value) : null,
				]),
			);
		}
		case "array":
			return [];
		case "string":
			return "FAKE";
		case "integer":
		case "number":
			return typeof schema.minimum === "number" ? schema.minimum : 1;
		case "boolean":
			return false;
		default:
			return null;
	}
}

const RETRIED_KINDS = new Set<EngineErrorKind>(["rate-limited", "overloaded", "transient"]);
const MAX_RETRIES = 4;
/**
 * Chapter calls, which `withRetries` passes through untouched: the translate
 * worker retries them itself with `retrying`, rebuilding every attempt from
 * what is sendable right then, so a retry never resends context blocked
 * during the backoff.
 */
const REBUILT_PURPOSES = new Set<Purpose>(["translate", "eval"]);

/**
 * Retries failed calls of every purpose except translate and eval (see
 * REBUILT_PURPOSES) with `retrying`. Every other kind of error, including
 * credit, spend-limit and auth errors, surfaces on the first response.
 */
export function withRetries(engine: Engine, baseDelayMs = 500): Engine {
	return {
		id: engine.id,
		complete: (request, signal) =>
			REBUILT_PURPOSES.has(request.purpose)
				? engine.complete(request, signal)
				: retrying(() => engine.complete(request, signal), signal, engine.id, baseDelayMs),
	};
}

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
