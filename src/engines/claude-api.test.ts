import { describe, expect, test } from "bun:test";
import Anthropic from "@anthropic-ai/sdk";
import { costUsd } from "../core/pricing.ts";
import { translateStep } from "../translate/index.ts";
import { makeBook } from "../translate/test-book.ts";
import { toEngineError } from "./call.ts";
import { createClaudeApiEngine, usageFromAnthropic } from "./claude-api.ts";
import {
	EngineError,
	type EngineErrorKind,
	type EngineRequest,
	type EngineResult,
	pausesRun,
} from "./engine.ts";
import { createFakeEngine } from "./fake.ts";

type Sent = { url: string; body: Record<string, unknown> };
type Reply = Response | "hang" | "network-error";

// A real Anthropic client whose fetch records each request and answers from `reply`.
function stubClient(reply: (sent: Sent) => Reply) {
	const sent: Sent[] = [];
	const client = new Anthropic({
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
	return { client, sent, engine: createClaudeApiEngine(client) };
}

const usage = {
	input_tokens: 1_000,
	cache_read_input_tokens: 8_000,
	cache_creation_input_tokens: 2_500,
	cache_creation: { ephemeral_5m_input_tokens: 2_000, ephemeral_1h_input_tokens: 500 },
	output_tokens: 3_000,
	output_tokens_details: { thinking_tokens: 1_000 },
};

// An SSE stream as the Messages API sends it for one text reply.
function messageStream(options: {
	text?: string;
	stopReason?: string;
	stopDetails?: { type: "refusal"; category: string | null; explanation: string | null } | null;
}): Response {
	const events = [
		{
			type: "message_start",
			message: {
				id: "msg_1",
				type: "message",
				role: "assistant",
				model: "claude-sonnet-5-5",
				content: [],
				container: null,
				diagnostics: null,
				stop_reason: null,
				stop_sequence: null,
				stop_details: null,
				usage: {
					...usage,
					output_tokens: 1,
					inference_geo: null,
					server_tool_use: null,
					service_tier: "standard",
					speed: "standard",
				},
			},
		},
		{
			type: "content_block_start",
			index: 0,
			content_block: { type: "text", text: "", citations: null },
		},
		{
			type: "content_block_delta",
			index: 0,
			delta: { type: "text_delta", text: options.text ?? "# Chapter 1\n\nHello." },
		},
		{ type: "content_block_stop", index: 0 },
		{
			type: "message_delta",
			delta: {
				stop_reason: options.stopReason ?? "end_turn",
				stop_sequence: null,
				stop_details: options.stopDetails ?? null,
				container: null,
			},
			usage: {
				output_tokens: usage.output_tokens,
				output_tokens_details: usage.output_tokens_details,
				input_tokens: null,
				cache_creation_input_tokens: null,
				cache_read_input_tokens: null,
				server_tool_use: null,
			},
		},
		{ type: "message_stop" },
	];
	const text = events.map((e) => `event: ${e.type}\ndata: ${JSON.stringify(e)}\n\n`).join("");
	return new Response(text, { headers: { "content-type": "text/event-stream" } });
}

function errorResponse(
	status: number,
	error: { type: string; message: string; error_code?: string },
	headers: Record<string, string> = {},
): Response {
	const { error_code, ...rest } = error;
	const body = {
		type: "error",
		error: { ...rest, ...(error_code && { details: { error_code } }) },
		request_id: "req_1",
	};
	return new Response(JSON.stringify(body), {
		status,
		headers: { "content-type": "application/json", ...headers },
	});
}

function request(overrides: Partial<EngineRequest> = {}): EngineRequest {
	return {
		purpose: "translate",
		model: "claude-sonnet-5-5",
		effort: "medium",
		thinking: "adaptive",
		prefix: "You translate Chinese into English.",
		body: "第一章\n\n你好。",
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

describe("claude-api request", () => {
	test("sends the prefix as one cached system block and the body as the only user message", async () => {
		const { engine, sent } = stubClient(() => messageStream({}));
		await engine.complete(request(), signal());
		await engine.complete(request({ cacheTtl: "long" }), signal());
		const [short, long] = sent.map((call) => call.body);
		expect(sent[0]?.url).toEndWith("/v1/messages");
		expect(short).toMatchObject({
			model: "claude-sonnet-5-5",
			max_tokens: 8_000,
			stream: true,
			system: [
				{
					type: "text",
					text: "You translate Chinese into English.",
					cache_control: { type: "ephemeral", ttl: "5m" },
				},
			],
			messages: [{ role: "user", content: "第一章\n\n你好。" }],
			output_config: { effort: "medium" },
		});
		expect(long).toMatchObject({ system: [{ cache_control: { type: "ephemeral", ttl: "1h" } }] });
		for (const key of ["tools", "tool_choice", "temperature", "top_p", "top_k"]) {
			expect(short).not.toHaveProperty(key);
		}
		expect(short?.messages).toHaveLength(1);
		expect(short?.output_config).not.toHaveProperty("format");
	});

	test("adds output_config.format only for JSON requests", async () => {
		const { engine, sent } = stubClient(() => messageStream({ text: '{"a":1}' }));
		const schema = { type: "object", properties: { a: { type: "number" } } };
		await engine.complete(request({ json: schema, effort: "low" }), signal());
		expect(sent[0]?.body.output_config).toEqual({
			effort: "low",
			format: { type: "json_schema", schema },
		});
	});

	test("omits system when the prefix is empty", async () => {
		const { engine, sent } = stubClient(() => messageStream({}));
		await engine.complete(request({ prefix: "" }), signal());
		expect(sent[0]?.body).not.toHaveProperty("system");
	});
});

describe("claude-api thinking", () => {
	test("adaptive on all three models", async () => {
		const { engine, sent } = stubClient(() => messageStream({}));
		for (const model of ["claude-opus-5-5", "claude-sonnet-5-5", "claude-haiku-5-5"] as const) {
			await engine.complete(request({ model }), signal());
		}
		expect(sent.map((call) => call.body.thinking)).toEqual([
			{ type: "adaptive" },
			{ type: "adaptive" },
			{ type: "adaptive" },
		]);
	});

	test("off sends between_tools on Sonnet and disabled on Haiku", async () => {
		const { engine, sent } = stubClient(() => messageStream({}));
		await engine.complete(request({ model: "claude-sonnet-5-5", thinking: "off" }), signal());
		await engine.complete(request({ model: "claude-haiku-5-5", thinking: "off" }), signal());
		expect(sent.map((call) => call.body.thinking)).toEqual([
			{ type: "between_tools" },
			{ type: "disabled" },
		]);
	});

	test("off on Opus, off above effort high and a non-Anthropic model reject before any fetch", async () => {
		const { engine, sent } = stubClient(() => messageStream({}));
		const bad = [
			request({ model: "claude-opus-5-5", thinking: "off" }),
			request({ model: "claude-haiku-5-5", thinking: "off", effort: "xhigh" }),
			request({ model: "gpt-6-luna" }),
		];
		for (const req of bad) {
			expect((await rejection(engine.complete(req, signal()))).kind).toBe("invalid-request");
		}
		expect(sent).toHaveLength(0);
	});
});

describe("claude-api results", () => {
	test("maps usage per the table and prices it with costUsd", async () => {
		const { engine } = stubClient(() => messageStream({ text: "# One\n\nHello." }));
		const result = await engine.complete(request(), signal());
		const expected = {
			inputUncached: 1_000,
			cacheRead: 8_000,
			cacheWriteShort: 2_000,
			cacheWriteLong: 500,
			output: 3_000,
			reasoning: 1_000,
		};
		expect(result).toMatchObject({ kind: "ok", text: "# One\n\nHello.", usage: expected });
		// Sonnet 5.5: 1000×2 + 8000×0.10 + 2000×2.50 + 500×4 + 3000×10 = 39,800 per million.
		expect(result.costUsd).toBeCloseTo(0.0398, 10);
		expect(result.costUsd).toBeCloseTo(costUsd("claude-sonnet-5-5", expected), 10);
		expect(result.costIsEstimate).toBe(false);
	});

	test("books an unsplit cache write under the requested lifetime", () => {
		const unsplit = { ...usage, cache_creation: null };
		expect(usageFromAnthropic(unsplit, "short")).toMatchObject({
			cacheWriteShort: 2_500,
			cacheWriteLong: 0,
		});
		expect(usageFromAnthropic(unsplit, "long")).toMatchObject({
			cacheWriteShort: 0,
			cacheWriteLong: 2_500,
		});
	});

	test("stop_reason refusal maps to a refusal with the category", async () => {
		const { engine } = stubClient(() =>
			messageStream({
				text: "",
				stopReason: "refusal",
				stopDetails: { type: "refusal", category: "general_harms", explanation: "policy" },
			}),
		);
		expect(await engine.complete(request(), signal())).toMatchObject({
			kind: "refusal",
			category: "general_harms",
			detail: "policy",
		});
	});

	test("a refusal keeps Claude's text reason in the detail", async () => {
		const { engine } = stubClient(() =>
			messageStream({
				text: "I can't translate this: it sexualizes a minor.",
				stopReason: "refusal",
				stopDetails: { type: "refusal", category: null, explanation: null },
			}),
		);
		expect(await engine.complete(request(), signal())).toMatchObject({
			kind: "refusal",
			detail: "I can't translate this: it sexualizes a minor.",
		});
	});

	test("a refusal leaves partial translation text out of the detail", async () => {
		const { engine } = stubClient(() =>
			messageStream({
				text: "The child waved",
				stopReason: "refusal",
				stopDetails: { type: "refusal", category: null, explanation: "graphic violence" },
			}),
		);
		expect(await engine.complete(request(), signal())).toMatchObject({
			kind: "refusal",
			detail: "graphic violence",
		});
	});

	test("max_tokens and model_context_window_exceeded map to truncated", async () => {
		for (const stopReason of ["max_tokens", "model_context_window_exceeded"]) {
			const { engine } = stubClient(() => messageStream({ text: "# One\n\nHal", stopReason }));
			expect(await engine.complete(request(), signal())).toMatchObject({
				kind: "truncated",
				text: "# One\n\nHal",
			});
		}
	});
});

describe("claude-api errors", () => {
	const cases: {
		name: string;
		reply: Reply;
		kind: EngineErrorKind;
		code?: string;
		retryAfterMs?: number;
	}[] = [
		{
			name: "401",
			reply: errorResponse(401, { type: "authentication_error", message: "invalid x-api-key" }),
			kind: "auth",
		},
		{
			name: "403",
			reply: errorResponse(403, { type: "permission_error", message: "no access" }),
			kind: "auth",
		},
		{
			name: "402",
			reply: errorResponse(402, { type: "billing_error", message: "payment required" }),
			kind: "credit-exhausted",
		},
		{
			name: "billing_error type",
			reply: errorResponse(400, { type: "billing_error", message: "billing problem" }),
			kind: "credit-exhausted",
		},
		{
			name: "400 credit balance too low",
			reply: errorResponse(400, {
				type: "invalid_request_error",
				message:
					"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.",
			}),
			kind: "credit-exhausted",
		},
		{
			name: "429 enforced_spend_limit_reached",
			reply: errorResponse(429, {
				type: "rate_limit_error",
				message: "monthly usage threshold reached",
				error_code: "enforced_spend_limit_reached",
			}),
			kind: "spend-limit",
			code: "enforced_spend_limit_reached",
		},
		{
			name: "400 user-set usage limit",
			reply: errorResponse(400, {
				type: "invalid_request_error",
				message:
					"You have reached your specified API usage limits. You will regain access on 2027-01-01.",
			}),
			kind: "spend-limit",
		},
		{
			name: "other 429 with retry-after",
			reply: errorResponse(
				429,
				{ type: "rate_limit_error", message: "slow down" },
				{ "retry-after": "7" },
			),
			kind: "rate-limited",
			retryAfterMs: 7_000,
		},
		{
			name: "overloaded_error mid-stream",
			reply: new Response(
				'event: error\ndata: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}\n\n',
				{ headers: { "content-type": "text/event-stream" } },
			),
			kind: "overloaded",
		},
		{
			name: "529",
			reply: errorResponse(529, { type: "overloaded_error", message: "Overloaded" }),
			kind: "overloaded",
		},
		{
			name: "503",
			reply: errorResponse(503, { type: "api_error", message: "unavailable" }),
			kind: "overloaded",
		},
		...[400, 404, 413, 422].map((status) => ({
			name: `${status}`,
			reply: errorResponse(status, { type: "invalid_request_error", message: "bad request" }),
			kind: "invalid-request" as const,
		})),
		{
			name: "500",
			reply: errorResponse(500, { type: "api_error", message: "internal" }),
			kind: "transient",
		},
		{ name: "connection error", reply: "network-error", kind: "transient" },
	];

	for (const c of cases) {
		test(`${c.name} maps to ${c.kind}`, async () => {
			const { engine } = stubClient(() => c.reply);
			const error = await rejection(engine.complete(request(), signal()));
			expect(error.kind).toBe(c.kind);
			expect(error.detail.engine).toBe("claude-api");
			if (c.code) expect(error.detail.code).toBe(c.code);
			if (c.retryAfterMs) expect(error.detail.retryAfterMs).toBe(c.retryAfterMs);
			const pausing = ["credit-exhausted", "spend-limit", "auth"].includes(c.kind);
			expect(pausesRun(error)).toBe(pausing);
		});
	}

	test("CredentialsError maps to auth", () => {
		const error = toEngineError("claude-api", new Anthropic.CredentialsError("no credentials"));
		expect(error.kind).toBe("auth");
		expect(pausesRun(error)).toBe(true);
	});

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

// The Claude refusal detail decides whether translate treats a refusal as a minors block.
describe("claude-api refusal detail through translate", () => {
	async function translateOnce(reply: Parameters<typeof messageStream>[0]) {
		const { ws, cleanup } = makeBook("zh", { raw: 4, human: 3 });
		try {
			ws.store.startRun("test");
			const { engine } = stubClient(() => messageStream(reply));
			const fallback = createFakeEngine({ id: "openai-api" });
			const step = translateStep(
				ws,
				(id) =>
					id === "claude-api" ? { kind: "ready", engine } : { kind: "ready", engine: fallback },
				1,
				{
					purpose: "translate",
					range: null,
					limit: null,
					retryFlagged: false,
					choice: ws.config.translate,
				},
			);
			const job = step.jobs[0];
			if (!job) throw new Error("no jobs");
			await step.worker(job, signal());
			return {
				saved: ws.store.currentTranslation(job.rawIndex, "translate"),
				flagged: ws.store.getNotes(job.rawIndex)?.contentFlags.minorsInSexualContent,
				fallbackCalls: fallback.calls.length,
			};
		} finally {
			cleanup();
		}
	}

	test("partial prose naming a child does not block a refusal explained otherwise", async () => {
		const out = await translateOnce({
			text: '"I cannot stay," the child said.',
			stopReason: "refusal",
			stopDetails: { type: "refusal", category: null, explanation: "graphic violence" },
		});
		expect(out.saved?.status).not.toBe("blocked");
		expect(out.flagged).toBe(false);
		expect(out.fallbackCalls).toBe(1);
	});

	test("a text-only minors reason blocks the chapter with no fallback", async () => {
		const out = await translateOnce({
			text: "This request was declined because it involves sexual content with minors.",
			stopReason: "refusal",
			stopDetails: { type: "refusal", category: null, explanation: null },
		});
		expect(out.saved?.status).toBe("blocked");
		expect(out.flagged).toBe(true);
		expect(out.fallbackCalls).toBe(0);
	});

	test("a minors reason late in a long text-only refusal still blocks the chapter", async () => {
		const out = await translateOnce({
			text: `${"Some preamble before the reason. ".repeat(40)}It involves sexual content with minors.`,
			stopReason: "refusal",
			stopDetails: { type: "refusal", category: null, explanation: null },
		});
		expect(out.saved?.status).toBe("blocked");
		expect(out.fallbackCalls).toBe(0);
	});
});
