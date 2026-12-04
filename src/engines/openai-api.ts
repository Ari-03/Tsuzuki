// The `openai-api` engine: the OpenAI Responses API through the official SDK.
// ARCHITECTURE section 6 is the spec; field names follow the openai 7.69.0
// typings.

import type OpenAI from "openai";
import type {
	Response,
	ResponseCreateParamsNonStreaming,
	ResponseError,
	ResponseInputItem,
	ResponseUsage,
} from "openai/resources/responses/responses";
import { costUsd, providerOf } from "../core/pricing.ts";
import { type Usage, ZERO_USAGE } from "../core/types.ts";
import { toEngineError } from "./call.ts";
import {
	type Engine,
	EngineError,
	type EngineErrorKind,
	type EngineRequest,
	type EngineResult,
} from "./engine.ts";

/**
 * Maps Responses API usage to the common Usage shape. OpenAI's `input_tokens`
 * includes cache reads and writes, so both are subtracted to get the uncached
 * part. A write total without the 30m/12h split is booked under the lifetime
 * the request asked for.
 */
export function usageFromOpenAi(
	usage: Pick<
		ResponseUsage,
		"input_tokens" | "input_tokens_details" | "output_tokens" | "output_tokens_details"
	>,
	requestedTtl: "short" | "long",
): Usage {
	const details = usage.input_tokens_details;
	const cacheRead = details.cached_tokens ?? 0;
	const writeTotal = details.cache_write_tokens ?? 0;
	const split = details.cache_write_tokens_details;
	const splitTotal = split ? split.ttl_30m_tokens + split.ttl_12h_tokens : 0;
	const unsplit = splitTotal > 0 ? 0 : writeTotal;
	return {
		inputUncached: usage.input_tokens - cacheRead - writeTotal,
		cacheRead,
		cacheWriteShort: (split?.ttl_30m_tokens ?? 0) + (requestedTtl === "short" ? unsplit : 0),
		cacheWriteLong: (split?.ttl_12h_tokens ?? 0) + (requestedTtl === "long" ? unsplit : 0),
		output: usage.output_tokens,
		reasoning: usage.output_tokens_details?.reasoning_tokens ?? 0,
	};
}

/** Builds the `openai-api` engine on an injected client (tests pass one with a stub `fetch`). */
export function createOpenAiApiEngine(client: OpenAI): Engine {
	return {
		id: "openai-api",
		async complete(request, signal) {
			const params = paramsFor(request);
			let response: Response;
			try {
				response = await client.responses.create(params, { signal });
			} catch (error) {
				throw signal.aborted
					? new EngineError("aborted", "aborted", { engine: "openai-api" }, error)
					: toEngineError("openai-api", error);
			}
			return resultFrom(request, response);
		},
	};
}

// Validates the request and builds the Responses API body. Throws before any
// network call when the model is not an OpenAI model.
function paramsFor(request: EngineRequest): ResponseCreateParamsNonStreaming {
	const { model, prefix, body, json } = request;
	if (providerOf(model) !== "openai") {
		throw new EngineError("invalid-request", `${model} is not an OpenAI model`, {
			engine: "openai-api",
		});
	}
	// The prefix goes in a leading developer message, not `instructions`,
	// because top-level instructions are never cached on GPT-6.2+.
	const developer: ResponseInputItem[] =
		prefix === ""
			? []
			: [
					{
						role: "developer",
						content: [
							{
								type: "input_text",
								text: prefix,
								prompt_cache_breakpoint: {
									mode: "explicit",
									ttl: request.cacheTtl === "short" ? "30m" : "12h",
								},
							},
						],
					},
				];
	return {
		model,
		store: false,
		input: [...developer, { role: "user", content: body }],
		reasoning: { effort: request.thinking === "off" ? "none" : request.effort },
		max_output_tokens: request.maxOutputTokens,
		...(json && {
			text: { format: { type: "json_schema", name: "reply", schema: json, strict: true } },
		}),
	};
}

function resultFrom(request: EngineRequest, response: Response): EngineResult {
	if (response.status === "failed") throw failedError(response.error);
	const usage = response.usage ? usageFromOpenAi(response.usage, request.cacheTtl) : ZERO_USAGE;
	const billed = {
		engine: "openai-api" as const,
		model: request.model,
		usage,
		costUsd: costUsd(request.model, usage),
		costIsEstimate: false,
	};
	const parts = response.output.flatMap((item) => (item.type === "message" ? item.content : []));
	const refusal = parts.find((part) => part.type === "refusal");
	if (refusal) return { ...billed, kind: "refusal", category: null, detail: refusal.refusal };
	const reason = response.incomplete_details?.reason;
	if (response.status === "incomplete" && reason === "content_filter") {
		return {
			...billed,
			kind: "refusal",
			category: "content_filter",
			detail: "incomplete: content_filter",
		};
	}
	const text = parts.flatMap((part) => (part.type === "output_text" ? [part.text] : [])).join("");
	if (response.status === "incomplete") return { ...billed, kind: "truncated", text };
	return { ...billed, kind: "ok", text };
}

// A response with `status: "failed"` carries its own error code instead of an HTTP error.
function failedError(error: ResponseError | null): EngineError {
	const code = error?.code;
	const kind: EngineErrorKind =
		code === "rate_limit_exceeded"
			? "rate-limited"
			: code === "server_error" || code === undefined
				? "transient"
				: "invalid-request";
	return new EngineError(kind, error?.message ?? "response failed", {
		engine: "openai-api",
		...(code && { code }),
	});
}
