import { describe, expect, test } from "bun:test";
import OpenAI from "openai";
import { costUsd } from "../core/pricing.ts";
import {
	EngineError,
	type EngineErrorKind,
	type EngineRequest,
	type EngineResult,
	pausesRun,
} from "./engine.ts";
import { createOpenAiApiEngine, usageFromOpenAi } from "./openai-api.ts";

type Sent = { url: string; body: Record<string, unknown> };
type Reply = Response | "hang" | "network-error";

// A real OpenAI client whose fetch records each request and answers from `reply`.
function stubClient(reply: (sent: Sent) => Reply) {
	const sent: Sent[] = [];
	const client = new OpenAI({
		apiKey: "test-key",
		maxRetries: 0,
		fetch: async (input, init) => {
			const call = { url: String(input), body: JSON.parse(String(init?.body ?? "{}")) };
			sent.push(call);
			const answer = reply(call);
			if (answer === "network-error") throw new TypeError("fetch failed");
			if (answer !== "hang") return answer;
			return new Promise<Response>((_, reject) => {
				init?.signal?.addEventListener("abort", () =>
					reject(new DOMException("The operation was aborted.", "AbortError")),
				);
			});
		},
	});
	return { client, sent, engine: createOpenAiApiEngine(client) };
}

const usage = {
	input_tokens: 10_000,
	input_tokens_details: { cached_tokens: 8_000, cache_write_tokens: 500 },
	output_tokens: 2_000,
	output_tokens_details: { reasoning_tokens: 600 },
	total_tokens: 12_000,
};

type Part = { type: "output_text"; text: string } | { type: "refusal"; refusal: string };

// A Responses API body. Unset fields default to a completed text reply.
function responseJson(
	options: {
		parts?: Part[];
		status?: string;
		incomplete?: string;
		error?: { code: string; message: string };
		usage?: object;
	} = {},
): Response {
	const parts = options.parts ?? [{ type: "output_text", text: "# One\n\nHello." }];
	const body = {
		id: "resp_1",
		object: "response",
		created_at: 0,
		model: "gpt-6.2-sol",
		status: options.status ?? "completed",
		error: options.error ?? null,
		incomplete_details: options.incomplete ? { reason: options.incomplete } : null,
		output: [
			{ type: "reasoning", id: "rs_1", summary: [] },
			{
				type: "message",
				id: "msg_1",
				role: "assistant",
				status: "completed",
				content: parts.map((part) =>
					part.type === "output_text" ? { ...part, annotations: [] } : part,
				),
			},
		],
		usage: options.usage ?? usage,
	};
	return new Response(JSON.stringify(body), { headers: { "content-type": "application/json" } });
}

function errorResponse(
	status: number,
	error: { code: string | null; message: string; type?: string },
	headers: Record<string, string> = {},
): Response {
	return new Response(JSON.stringify({ error: { param: null, type: "error", ...error } }), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function request(overrides: Partial<EngineRequest> = {}): EngineRequest {
	return {
		purpose: "translate",
		model: "gpt-6.2-sol",
		effort: "medium",
		thinking: "adaptive",
		prefix: "You translate Korean into English.",
		body: "제1장\n\n안녕.",
		json: null,
		generation: 1,
		subjects: [],
		maxOutputTokens: 8_000,
		cacheTtl: "short",
		...overrides,
	};
}

const signal = () => new AbortController().signal;

async function rejection(promise: Promise<EngineResult>): Promise<EngineError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof EngineError) return error;
		throw error;
	}
	throw new Error("expected the call to reject");
}

describe("openai-api request", () => {
	test("puts the prefix in a leading developer message with the explicit breakpoint", async () => {
		const { engine, sent } = stubClient(() => responseJson());
		await engine.complete(request(), signal());
		await engine.complete(request({ cacheTtl: "long" }), signal());
		const [short, long] = sent.map((call) => call.body);
		expect(sent[0]?.url).toEndWith("/responses");
		expect(short).toEqual({
			model: "gpt-6.2-sol",
			store: false,
			input: [
				{
					role: "developer",
					content: [
						{
							type: "input_text",
							text: "You translate Korean into English.",
							prompt_cache_breakpoint: { mode: "explicit", ttl: "30m" },
						},
					],
				},
				{ role: "user", content: "제1장\n\n안녕." },
			],
			reasoning: { effort: "medium" },
			max_output_tokens: 8_000,
		});
		expect(short).not.toHaveProperty("instructions");
		expect(long).toHaveProperty(["input", 0, "content", 0, "prompt_cache_breakpoint"], {
			mode: "explicit",
			ttl: "12h",
		});
	});

	test("thinking off sends effort none", async () => {
		const { engine, sent } = stubClient(() => responseJson());
		await engine.complete(request({ thinking: "off", effort: "low" }), signal());
		expect(sent[0]?.body.reasoning).toEqual({ effort: "none" });
	});

	test("JSON requests send a strict json_schema text format", async () => {
		const { engine, sent } = stubClient(() => responseJson());
		const schema = { type: "object", properties: { a: { type: "number" } } };
		await engine.complete(request({ json: schema }), signal());
		expect(sent[0]?.body.text).toEqual({
			format: { type: "json_schema", name: "reply", schema, strict: true },
		});
	});

	test("a non-OpenAI model rejects before any fetch", async () => {
		const { engine, sent } = stubClient(() => responseJson());
		const error = await rejection(
			engine.complete(request({ model: "claude-haiku-5-5" }), signal()),
		);
		expect(error.kind).toBe("invalid-request");
		expect(sent).toHaveLength(0);
	});
});

describe("openai-api results", () => {
	test("maps usage: cached and written tokens come out of input_tokens", async () => {
		const { engine } = stubClient(() => responseJson());
		const result = await engine.complete(request(), signal());
		const expected = {
			inputUncached: 1_500,
			cacheRead: 8_000,
			cacheWriteShort: 500,
			cacheWriteLong: 0,
			output: 2_000,
			reasoning: 600,
		};
		expect(result).toMatchObject({ kind: "ok", text: "# One\n\nHello.", usage: expected });
		// gpt-6.2-sol: 1500×2 + 8000×0.10 + 500×2.50 + 2000×10 = 25,050 per million.
		expect(result.costUsd).toBeCloseTo(0.02505, 10);
		expect(result.costUsd).toBeCloseTo(costUsd("gpt-6.2-sol", expected), 10);
	});

	test("uses the 30m/12h split when the provider sends it", () => {
		const split = {
			...usage,
			input_tokens_details: {
				cached_tokens: 8_000,
				cache_write_tokens: 500,
				cache_write_tokens_details: { ttl_30m_tokens: 200, ttl_12h_tokens: 300 },
			},
		};
		expect(usageFromOpenAi(split, "short")).toMatchObject({
			inputUncached: 1_500,
			cacheWriteShort: 200,
			cacheWriteLong: 300,
		});
		expect(usageFromOpenAi(usage, "long")).toMatchObject({
			cacheWriteShort: 0,
			cacheWriteLong: 500,
		});
	});

	test("a refusal part maps to refusal", async () => {
		const { engine } = stubClient(() =>
			responseJson({ parts: [{ type: "refusal", refusal: "I can't help with that." }] }),
		);
		expect(await engine.complete(request(), signal())).toMatchObject({
			kind: "refusal",
			detail: "I can't help with that.",
		});
	});

	test("incomplete with content_filter maps to refusal", async () => {
		const { engine } = stubClient(() =>
			responseJson({ status: "incomplete", incomplete: "content_filter" }),
		);
		expect(await engine.complete(request(), signal())).toMatchObject({
			kind: "refusal",
			category: "content_filter",
		});
	});

	test("incomplete with max_output_tokens maps to truncated", async () => {
		const { engine } = stubClient(() =>
			responseJson({
				status: "incomplete",
				incomplete: "max_output_tokens",
				parts: [{ type: "output_text", text: "# One\n\nHal" }],
			}),
		);
		expect(await engine.complete(request(), signal())).toMatchObject({
			kind: "truncated",
			text: "# One\n\nHal",
		});
	});

	test("status failed throws an EngineError from response.error.code", async () => {
		const failed = (code: string) => () =>
			responseJson({ status: "failed", error: { code, message: code } });
		const expectations = [
			["server_error", "transient"],
			["rate_limit_exceeded", "rate-limited"],
			["invalid_prompt", "invalid-request"],
		] as const;
		for (const [code, kind] of expectations) {
			const { engine } = stubClient(failed(code));
			const error = await rejection(engine.complete(request(), signal()));
			expect(error).toMatchObject({ kind, detail: { engine: "openai-api", code } });
		}
	});
});

describe("openai-api errors", () => {
	const cases: {
		name: string;
		reply: Reply;
		kind: EngineErrorKind;
		code?: string;
		retryAfterMs?: number;
	}[] = [
		{
			name: "401",
			reply: errorResponse(401, { code: "invalid_api_key", message: "bad key" }),
			kind: "auth",
		},
		{ name: "403", reply: errorResponse(403, { code: null, message: "forbidden" }), kind: "auth" },
		{
			name: "429 insufficient_quota",
			reply: errorResponse(429, {
				code: "insufficient_quota",
				type: "insufficient_quota",
				message: "quota",
			}),
			kind: "credit-exhausted",
			code: "insufficient_quota",
		},
		{
			name: "429 credit_balance_exhausted",
			reply: errorResponse(429, { code: "credit_balance_exhausted", message: "no credit" }),
			kind: "credit-exhausted",
			code: "credit_balance_exhausted",
		},
		{
			name: "429 *_spend_limit_exceeded",
			reply: errorResponse(429, { code: "project_spend_limit_exceeded", message: "limit" }),
			kind: "spend-limit",
			code: "project_spend_limit_exceeded",
		},
		{
			name: "other 429 with retry-after",
			reply: errorResponse(
				429,
				{ code: "rate_limit_exceeded", message: "slow down" },
				{ "retry-after": "3" },
			),
			kind: "rate-limited",
			retryAfterMs: 3_000,
		},
		...[400, 404, 422].map((status) => ({
			name: `${status}`,
			reply: errorResponse(status, { code: "invalid_value", message: "bad request" }),
			kind: "invalid-request" as const,
		})),
		{
			name: "500",
			reply: errorResponse(500, { code: null, message: "internal" }),
			kind: "transient",
		},
		{
			name: "503",
			reply: errorResponse(503, { code: null, message: "unavailable" }),
			kind: "transient",
		},
		{ name: "connection error", reply: "network-error", kind: "transient" },
	];

	for (const c of cases) {
		test(`${c.name} maps to ${c.kind}`, async () => {
			const { engine } = stubClient(() => c.reply);
			const error = await rejection(engine.complete(request(), signal()));
			expect(error.kind).toBe(c.kind);
			expect(error.detail.engine).toBe("openai-api");
			if (c.code) expect(error.detail.code).toBe(c.code);
			if (c.retryAfterMs) expect(error.detail.retryAfterMs).toBe(c.retryAfterMs);
			const pausing = ["credit-exhausted", "spend-limit", "auth"].includes(c.kind);
			expect(pausesRun(error)).toBe(pausing);
		});
	}

	test("aborting the signal mid-call rejects with aborted", async () => {
		const { engine, sent } = stubClient(() => "hang");
		const controller = new AbortController();
		const pending = rejection(engine.complete(request(), controller.signal));
		while (sent.length === 0) await Bun.sleep(1);
		controller.abort();
		const error = await pending;
		expect(error.kind).toBe("aborted");
		expect(pausesRun(error)).toBe(false);
	});
});
