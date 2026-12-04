// The Engine contract. Every provider adapter implements it and the rest of
// the pipeline never learns which one ran. Contract file: only the architect
// changes it.

import type { ModelId } from "../core/pricing.ts";
import type { ChapterRange, Effort, EngineId, Purpose, Usage } from "../core/types.ts";

/** A JSON Schema object for structured output. */
export type JsonSchema = { [key: string]: unknown };

/**
 * One model call. `prefix` is the reusable part: adapters send it first and
 * mark the cache breakpoint after it. `body` is the per-call part. When `json`
 * is set the reply text is JSON that matches the schema.
 */
export type EngineRequest = {
	purpose: Purpose;
	model: ModelId;
	effort: Effort;
	/** `off` turns thinking off where the model allows it; adapters reject it where it does not. */
	thinking: "adaptive" | "off";
	prefix: string;
	body: string;
	json: JsonSchema | null;
	maxOutputTokens: number;
	/** Cache lifetime for `prefix`: 5m/1h on Anthropic, 30m/12h on OpenAI. */
	cacheTtl: "short" | "long";
	/** The clearance generation read before anything in this request was built. */
	generation: number;
	/**
	 * The raw chapters a refusal of this request naming minors blocks: those
	 * whose text, or whose paired human text, the prompt carries (section 10).
	 */
	subjects: ChapterRange[];
};

/** What every completed call reports, whatever its outcome. */
type Billed = {
	engine: EngineId;
	model: ModelId;
	usage: Usage;
	costUsd: number;
	/** True for `claude-plan`, where dollars are an API-equivalent estimate. */
	costIsEstimate: boolean;
};

/**
 * A call the provider answered. A refusal and a cut-off reply are results,
 * not errors: they cost money and the pipeline decides what to do next.
 */
export type EngineResult = Billed &
	(
		| { kind: "ok"; text: string }
		| { kind: "refusal"; category: string | null; detail: string }
		| { kind: "truncated"; text: string }
	);

/**
 * Why a call failed without an answer.
 * - credit-exhausted, spend-limit, auth: nothing will work until the owner acts.
 * - rate-limited, overloaded: the provider wants us to slow down.
 * - aborted: we cancelled it (stop).
 * - invalid-request: the provider rejected this request (bad parameter, prompt too long).
 * - transient: network or server error left after retries (the clearance gate retries every purpose).
 * - clearance-changed: the clearance generation moved after the request was built (ADR 0001).
 */
export type EngineErrorKind =
	| "credit-exhausted"
	| "spend-limit"
	| "auth"
	| "rate-limited"
	| "overloaded"
	| "aborted"
	| "invalid-request"
	| "transient"
	| "clearance-changed";

/** Kinds that pause the whole run instead of failing one chapter. */
export const PAUSING_KINDS = [
	"credit-exhausted",
	"spend-limit",
	"auth",
	"clearance-changed",
] as const satisfies readonly EngineErrorKind[];

/** Extra facts about a failure, for logs and backoff. */
export type EngineErrorDetail = {
	engine: EngineId;
	status?: number;
	/** Provider error code, e.g. `enforced_spend_limit_reached` or `insufficient_quota`. */
	code?: string;
	/** From a `retry-after` header, when the provider sent one. */
	retryAfterMs?: number;
};

/** The only error an Engine may throw. Adapters map every SDK error to one of these. */
export class EngineError extends Error {
	readonly kind: EngineErrorKind;
	readonly detail: EngineErrorDetail;

	constructor(kind: EngineErrorKind, message: string, detail: EngineErrorDetail, cause?: unknown) {
		super(message, { cause });
		this.name = "EngineError";
		this.kind = kind;
		this.detail = detail;
	}
}

/** True when the run controller must pause on this error. */
export function pausesRun(error: EngineError): boolean {
	return PAUSING_KINDS.some((kind) => kind === error.kind);
}

/**
 * A provider behind one method. `complete` resolves with an EngineResult or
 * rejects with an EngineError, and nothing else. Aborting `signal` rejects
 * with kind `aborted`.
 */
export interface Engine {
	readonly id: EngineId;
	complete(request: EngineRequest, signal: AbortSignal): Promise<EngineResult>;
}

/** What the engine factory returns: a usable engine, or why there is none. */
export type EngineAvailability =
	| { kind: "ready"; engine: Engine }
	| { kind: "unavailable"; id: EngineId; reason: string };

/** Looks up an engine by id. The CLI passes the real factory; tests pass fakes. */
export type EngineProvider = (id: EngineId) => EngineAvailability;
