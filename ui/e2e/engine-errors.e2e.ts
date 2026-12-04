// Real provider errors in the production build (round 6, ACCEPTANCE criterion 21):
// the bundle's own claude-api engine against a loopback mock of the Messages API.
// A credit-balance 400 pauses the run after one request; 529s are retried in
// the gate and the chapter is saved. Both broke when ui/server.ts loaded a
// second copy of the engines, whose EngineError the bundle's checks missed.

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { machineChapter } from "../../tests/e2e/helpers.ts";
import { type App, startApp } from "./harness.ts";

const CREDIT_TOO_LOW =
	"Your credit balance is too low to access the Anthropic API. Please go to Plans & Billing to upgrade or purchase credits.";

/** How the mock answers its nth request (from 1); null streams a translation. */
type Script = (n: number) => { status: number; type: string; message: string } | null;

let script: Script = () => null;
const requests: string[] = [];

// A Messages API stream that translates the chapter the request names.
function translation(body: string, model: string): Response {
	const n = Number(/## Chapter to translate\n\n\D*(\d+)/.exec(body)?.[1] ?? 0);
	const events: [string, unknown][] = [
		[
			"message_start",
			{
				type: "message_start",
				message: {
					id: "msg_mock",
					type: "message",
					role: "assistant",
					model,
					content: [],
					stop_reason: null,
					stop_sequence: null,
					usage: { input_tokens: 100, output_tokens: 1 },
				},
			},
		],
		[
			"content_block_start",
			{ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
		],
		[
			"content_block_delta",
			{
				type: "content_block_delta",
				index: 0,
				delta: { type: "text_delta", text: machineChapter("zh", n) },
			},
		],
		["content_block_stop", { type: "content_block_stop", index: 0 }],
		[
			"message_delta",
			{
				type: "message_delta",
				delta: { stop_reason: "end_turn", stop_sequence: null },
				usage: { output_tokens: 200 },
			},
		],
		["message_stop", { type: "message_stop" }],
	];
	const text = events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
	return new Response(text.join(""), { headers: { "content-type": "text/event-stream" } });
}

const mock = Bun.serve({
	hostname: "127.0.0.1",
	port: 0,
	async fetch(request) {
		const params: { model: string; messages: { content: string }[] } = await request.json();
		const body = params.messages[0]?.content ?? "";
		requests.push(body);
		const error = script(requests.length);
		if (!error) return translation(body, params.model);
		return Response.json(
			{ type: "error", error: { type: error.type, message: error.message } },
			// retry-after-ms 0 keeps the gate's backoff out of the test's time.
			{ status: error.status, headers: { "retry-after-ms": "0" } },
		);
	},
});

const saved = { key: process.env.ANTHROPIC_API_KEY, url: process.env.ANTHROPIC_BASE_URL };
let app: App;
beforeAll(async () => {
	process.env.ANTHROPIC_API_KEY = "sk-ant-mock";
	process.env.ANTHROPIC_BASE_URL = `http://127.0.0.1:${mock.port}`;
	app = await startApp({ realEngines: true });
});
afterAll(async () => {
	await app?.close();
	await mock.stop(true);
	for (const [name, value] of [
		["ANTHROPIC_API_KEY", saved.key],
		["ANTHROPIC_BASE_URL", saved.url],
	] as const) {
		if (value === undefined) delete process.env[name];
		else process.env[name] = value;
	}
});

// Opens the novel and starts translating at most `chapters` chapters from the dialog.
async function translate(id: string, chapters: number) {
	const { page } = app;
	await page.goto(`${app.url}/n/${id}`);
	await page.locator('section[data-hydrated="true"]').waitFor();
	await page.getByRole("button", { name: "Translate…" }).click();
	const dialog = page.getByRole("dialog", { name: "Translate" });
	await dialog.getByLabel("at most").fill(String(chapters));
	await dialog.getByText(new RegExp(`^Sends ${chapters} chapters?, estimated`)).waitFor();
	await dialog.getByRole("button", { name: "Start translating" }).click();
	await dialog.waitFor({ state: "hidden" });
	return page;
}

describe("provider errors in the production build", () => {
	test("a credit-balance 400 pauses the run after one request, with the message and Resume", async () => {
		requests.length = 0;
		script = () => ({ status: 400, type: "invalid_request_error", message: CREDIT_TOO_LOW });
		const page = await translate(await app.makeNovel("prepassed", "no-credit"), 3);

		const panel = page.getByRole("region", { name: "Run in progress" });
		await panel.getByText(/^Paused: the provider says the account is out of credit/).waitFor({
			timeout: 15_000,
		});
		await panel.getByText(CREDIT_TOO_LOW, { exact: false }).waitFor();
		await panel.getByRole("button", { name: "Resume" }).waitFor();
		// Paused, not retrying: no second request comes.
		await Bun.sleep(1000);
		expect(requests.length).toBe(1);
		expect(app.runs.activity("no-credit")?.kind).toBe("run");
		expect(app.errors).toEqual([]);
	});

	test("two 529 overloaded answers are retried in the gate; the chapter is saved, none failed", async () => {
		requests.length = 0;
		script = (n) =>
			n <= 2 ? { status: 529, type: "overloaded_error", message: "Overloaded" } : null;
		const page = await translate(await app.makeNovel("prepassed", "overloaded"), 1);

		const end = page.getByRole("region", { name: "Last run" });
		await end.getByText(/^Translate finished\. 1 chapter saved\.$/).waitFor({ timeout: 30_000 });
		// The same chapter three times: the gate retried it, the controller never counted a failure.
		expect(requests.length).toBe(3);
		expect(new Set(requests).size).toBe(1);
		expect(app.errors).toEqual([]);
	});
});
