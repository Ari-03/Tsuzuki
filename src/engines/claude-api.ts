// The `claude-api` engine: the Anthropic Messages API through the official
// SDK. ARCHITECTURE section 6 is the spec; field names follow the
// @anthropic-ai/sdk 1.17.0 typings.

import type Anthropic from "@anthropic-ai/sdk";
import type {
	Usage as AnthropicUsage,
	Message,
	MessageStreamParams,
	ThinkingConfigParam,
} from "@anthropic-ai/sdk/resources/messages/messages";
import { costUsd, type ModelId, type PRICES, providerOf } from "../core/pricing.ts";
import type { Usage } from "../core/types.ts";
import { looksLikeRefusal } from "../text/index.ts";
import { toEngineError } from "./call.ts";
import { type Engine, EngineError, type EngineRequest, type EngineResult } from "./engine.ts";

/** Priced models served by Anthropic. */
type ClaudeModel = {
	[K in ModelId]: (typeof PRICES)[K]["provider"] extends "anthropic" ? K : never;
}[ModelId];

// What thinking `off` sends per model. Null means the model cannot turn it off.
const THINKING_OFF: Record<ClaudeModel, ThinkingConfigParam | null> = {
	"claude-opus-5-5": null,
	"claude-sonnet-5-5": { type: "between_tools" },
	"claude-haiku-5-5": { type: "disabled" },
};

// Thinking `off` is only accepted at these efforts.
const OFF_EFFORTS = new Set(["low", "medium", "high"]);

function isClaudeModel(model: ModelId): model is ClaudeModel {
	return providerOf(model) === "anthropic";
}

/**
 * Maps Messages API usage to the common Usage shape. A cache-write total
 * without the 5m/1h split is booked under the lifetime the request asked for.
 */
export function usageFromAnthropic(
	usage: Pick<
		AnthropicUsage,
		| "input_tokens"
		| "output_tokens"
		| "cache_read_input_tokens"
		| "cache_creation_input_tokens"
		| "cache_creation"
		| "output_tokens_details"
	>,
	requestedTtl: "short" | "long",
): Usage {
	const split = usage.cache_creation;
	const splitTotal = split ? split.ephemeral_5m_input_tokens + split.ephemeral_1h_input_tokens : 0;
	const unsplit = splitTotal > 0 ? 0 : (usage.cache_creation_input_tokens ?? 0);
	return {
		inputUncached: usage.input_tokens,
		cacheRead: usage.cache_read_input_tokens ?? 0,
		cacheWriteShort:
			(split?.ephemeral_5m_input_tokens ?? 0) + (requestedTtl === "short" ? unsplit : 0),
		cacheWriteLong:
			(split?.ephemeral_1h_input_tokens ?? 0) + (requestedTtl === "long" ? unsplit : 0),
		output: usage.output_tokens,
		reasoning: usage.output_tokens_details?.thinking_tokens ?? 0,
	};
}

/** Builds the `claude-api` engine on an injected client (tests pass one with a stub `fetch`). */
export function createClaudeApiEngine(client: Anthropic): Engine {
	return {
		id: "claude-api",
		async complete(request, signal) {
			const params = paramsFor(request);
			try {
				const message = await client.messages.stream(params, { signal }).finalMessage();
				return resultFrom(request, message);
			} catch (error) {
				throw signal.aborted
					? new EngineError("aborted", "aborted", { engine: "claude-api" }, error)
					: toEngineError("claude-api", error);
			}
		},
	};
}

// Validates the request and builds the Messages API body. Throws before any
// network call when the model or thinking mode cannot be served.
function paramsFor(request: EngineRequest): MessageStreamParams {
	const { model, effort, prefix, body, json } = request;
	const reject = (message: string) =>
		new EngineError("invalid-request", message, { engine: "claude-api" });
	if (!isClaudeModel(model)) throw reject(`${model} is not an Anthropic model`);
	const thinking =
		request.thinking === "adaptive" ? { type: "adaptive" as const } : THINKING_OFF[model];
	if (!thinking) throw reject(`${model} cannot run with thinking off`);
	if (request.thinking === "off" && !OFF_EFFORTS.has(effort)) {
		throw reject(`thinking off needs effort high or below, got ${effort}`);
	}
	return {
		model,
		max_tokens: request.maxOutputTokens,
		...(prefix !== "" && {
			system: [
				{
					type: "text",
					text: prefix,
					cache_control: { type: "ephemeral", ttl: request.cacheTtl === "short" ? "5m" : "1h" },
				},
			],
		}),
		messages: [{ role: "user", content: body }],
		thinking,
		output_config: { effort, ...(json && { format: { type: "json_schema", schema: json } }) },
	};
}

function resultFrom(request: EngineRequest, message: Message): EngineResult {
	const usage = usageFromAnthropic(message.usage, request.cacheTtl);
	const billed = {
		engine: "claude-api" as const,
		model: request.model,
		usage,
		costUsd: costUsd(request.model, usage),
		costIsEstimate: false,
	};
	const text = message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("");
	switch (message.stop_reason) {
		case "end_turn":
		case "stop_sequence":
			return { ...billed, kind: "ok", text };
		case "refusal":
			// The detail is the pipeline's minors evidence. Claude may give its reason as text
			// instead of, or besides, the explanation; that text is kept only when it reads as a
			// refusal message, never when it is the partial translation streamed before the stop.
			// A refusal reply has no expected length, so only the phrase test applies.
			return {
				...billed,
				kind: "refusal",
				category: message.stop_details?.category ?? null,
				detail:
					[
						message.stop_details?.explanation,
						looksLikeRefusal(text, Number.POSITIVE_INFINITY) !== null && text.trim(),
					]
						.filter(Boolean)
						.join(" — ") || "stop_reason: refusal",
			};
		default:
			// max_tokens and model_context_window_exceeded; tool_use and pause_turn
			// cannot happen without tools, and an unfinished reply is treated as cut off.
			return { ...billed, kind: "truncated", text };
	}
}
