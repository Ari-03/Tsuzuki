// Helpers shared by every caller of an Engine: build a request from a model
// choice, hash a prompt, turn a result into a ledger row, read a JSON reply,
// and map either SDK's errors to an EngineError.

import { createHash } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { ChapterRange, EngineId, LedgerEntry, ModelChoice, Purpose } from "../core/types.ts";
import {
	EngineError,
	type EngineErrorKind,
	type EngineRequest,
	type EngineResult,
	type JsonSchema,
} from "./engine.ts";

/** Builds an EngineRequest from the configured model choice and the call's own parts. */
export function requestFor(
	choice: ModelChoice,
	parts: {
		purpose: Purpose;
		prefix: string;
		body: string;
		json: JsonSchema | null;
		maxOutputTokens: number;
		cacheTtl: "short" | "long";
		generation: number;
		subjects: ChapterRange[];
	},
): EngineRequest {
	return { model: choice.model, effort: choice.effort, thinking: choice.thinking, ...parts };
}

/**
 * sha256 of the model choice (engine, model, effort, thinking) and the full
 * prompt. Keys the reply caches and notes' `promptHash`.
 */
export function promptHash(choice: ModelChoice, prefix: string, body: string): string {
	const { engine, model, effort, thinking } = choice;
	return createHash("sha256")
		.update(`${engine}\n${model}\n${effort}\n${thinking}\n${prefix}\n${body}`)
		.digest("hex");
}

/**
 * sha256 of a request's prompt alone (prefix and body). Keys the refused
 * prompts: one refused for naming minors is never sent again, on any engine,
 * model, effort or thinking mode.
 */
export function refusalKey({ prefix, body }: Pick<EngineRequest, "prefix" | "body">): string {
	return createHash("sha256").update(`${prefix}\n${body}`).digest("hex");
}

/** The ledger row for one answered call. Every result is billed, so every result gets one. */
export function ledgerEntry(
	result: EngineResult,
	context: { runId: number; purpose: Purpose; rawIndex: number | null },
): LedgerEntry {
	return {
		...context,
		at: new Date().toISOString(),
		engine: result.engine,
		model: result.model,
		usage: result.usage,
		costUsd: result.costUsd,
		costIsEstimate: result.costIsEstimate,
		outcome: result.kind,
	};
}

/**
 * Reads the reply of a JSON-schema request. Throws an `invalid-request`
 * EngineError when the call did not end `ok`, the text is not JSON, or the
 * value fails `isValid`.
 */
export function parseJsonReply<T>(
	result: EngineResult,
	isValid: (value: unknown) => value is T,
): T {
	const fail = (message: string, cause?: unknown) =>
		new EngineError("invalid-request", message, { engine: result.engine }, cause);
	if (result.kind !== "ok") throw fail(`expected a JSON reply, got ${result.kind}`);
	let value: unknown;
	try {
		value = JSON.parse(result.text);
	} catch (error) {
		throw fail("reply is not valid JSON", error);
	}
	if (!isValid(value)) throw fail("reply JSON does not match the expected shape");
	return value;
}

/**
 * Maps anything an SDK call threw to an EngineError, per the error tables in
 * ARCHITECTURE section 6. EngineErrors pass through unchanged; anything
 * unrecognized is `transient`.
 */
export function toEngineError(engine: EngineId, error: unknown): EngineError {
	if (error instanceof EngineError) return error;
	const mapped: Mapped =
		error instanceof Anthropic.AnthropicError
			? anthropicKind(error)
			: error instanceof OpenAI.OpenAIError
				? openAiKind(error)
				: { kind: "transient", code: null };
	const message = error instanceof Error ? error.message : String(error);
	const apiError =
		error instanceof Anthropic.APIError || error instanceof OpenAI.APIError ? error : null;
	const status = apiError?.status;
	const retryAfterMs = apiError?.headers ? retryAfter(apiError.headers) : undefined;
	return new EngineError(
		mapped.kind,
		message,
		{
			engine,
			...(status !== undefined && { status }),
			...(mapped.code !== null && { code: mapped.code }),
			...(retryAfterMs !== undefined && { retryAfterMs }),
		},
		error,
	);
}

type Mapped = { kind: EngineErrorKind; code: string | null };

const CREDIT_TOO_LOW = /credit balance is too low/i;
const NAMES_A_LIMIT = /\b(spend|spending|usage) limit/i;
// Typed 429 codes that mean the organization's spend cap was hit. The
// architecture names the first; the 1.17.0 typings add the second.
const ANTHROPIC_SPEND_LIMIT_CODES = new Set([
	"enforced_spend_limit_reached",
	"contract_spend_limit_reached",
]);

function anthropicKind(error: InstanceType<typeof Anthropic.AnthropicError>): Mapped {
	if (error instanceof Anthropic.APIUserAbortError) return { kind: "aborted", code: null };
	if (error instanceof Anthropic.CredentialsError) return { kind: "auth", code: null };
	if (!(error instanceof Anthropic.APIError) || error instanceof Anthropic.APIConnectionError) {
		return { kind: "transient", code: null };
	}
	const { status, errorCode: code, type } = error;
	const text = error.apiMessage ?? error.message;
	const kind = ((): EngineErrorKind => {
		if (status === 401 || status === 403) return "auth";
		if (status === 402 || type === "billing_error") return "credit-exhausted";
		if (status === 400 && CREDIT_TOO_LOW.test(text)) return "credit-exhausted";
		if (code && ANTHROPIC_SPEND_LIMIT_CODES.has(code)) return "spend-limit";
		if (status === 400 && NAMES_A_LIMIT.test(text)) return "spend-limit";
		if (status === 429) return "rate-limited";
		// A mid-stream SSE error has no HTTP status, only the body's type.
		if (status === 529 || status === 503 || type === "overloaded_error") return "overloaded";
		if (status === 400 || status === 404 || status === 413 || status === 422) {
			return "invalid-request";
		}
		return "transient";
	})();
	return { kind, code };
}

const OPENAI_CREDIT_CODES = new Set(["insufficient_quota", "credit_balance_exhausted"]);

function openAiKind(error: InstanceType<typeof OpenAI.OpenAIError>): Mapped {
	if (error instanceof OpenAI.APIUserAbortError) return { kind: "aborted", code: null };
	if (!(error instanceof OpenAI.APIError) || error instanceof OpenAI.APIConnectionError) {
		return { kind: "transient", code: null };
	}
	const { status } = error;
	const code = error.code ?? null;
	const kind = ((): EngineErrorKind => {
		if (status === 401 || status === 403) return "auth";
		if (status === 429 && code && OPENAI_CREDIT_CODES.has(code)) return "credit-exhausted";
		if (code?.endsWith("_spend_limit_exceeded")) return "spend-limit";
		if (status === 429) return "rate-limited";
		if (status === 400 || status === 404 || status === 422) return "invalid-request";
		return "transient";
	})();
	return { kind, code };
}

/** `retry-after-ms`, else `retry-after` as seconds or an HTTP date. */
function retryAfter(headers: Headers): number | undefined {
	const ms = Number(headers.get("retry-after-ms") ?? Number.NaN);
	if (Number.isFinite(ms) && ms >= 0) return ms;
	const value = headers.get("retry-after");
	if (value === null) return undefined;
	const seconds = Number(value);
	if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
	const date = Date.parse(value);
	return Number.isNaN(date) ? undefined : Math.max(0, date - Date.now());
}
