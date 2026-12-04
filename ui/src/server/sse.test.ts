import { describe, expect, test } from "bun:test";
import type { RunSnapshot } from "../../../src/core/run.ts";
import { decodeEvent, type NovelEvent } from "../shared/events.ts";
import { createRunManager } from "./runs.ts";
import { sseResponse } from "./sse.ts";

/** A subscribe function the test drives by hand: `hello` first, then whatever `push` sends. */
function hub(hello: NovelEvent) {
	const listeners = new Set<(event: NovelEvent) => void>();
	return {
		listeners,
		push: (event: NovelEvent) => {
			for (const listener of listeners) listener(event);
		},
		subscribe(listener: (event: NovelEvent) => void) {
			listener(hello);
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	};
}

/** Reads a stream's text and splits it into SSE messages as they arrive. */
function reader(response: Response) {
	const body = response.body;
	if (!body) throw new Error("no body");
	const stream = body.pipeThrough(new TextDecoderStream()).getReader();
	let buffer = "";
	return {
		stream,
		/** The next message's lines (a frame ends with a blank line). */
		async next(): Promise<string[]> {
			for (;;) {
				const end = buffer.indexOf("\n\n");
				if (end >= 0) {
					const message = buffer.slice(0, end);
					buffer = buffer.slice(end + 2);
					return message.split("\n");
				}
				const { value, done } = await stream.read();
				if (done) throw new Error("stream ended");
				buffer += value;
			}
		},
	};
}

/** The event a framed message decodes to. */
function decoded(lines: string[]): NovelEvent | null {
	const field = (name: string) =>
		lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? "";
	return decodeEvent(field("event"), field("data"));
}

const hello: NovelEvent = { type: "hello", serverId: "s1", activity: null, last: null };

const snapshot: RunSnapshot = {
	state: { kind: "paused", reason: { kind: "budget", spentUsd: 1.5, budgetUsd: 1.5 } },
	total: 3,
	pending: 2,
	inFlight: 0,
	done: 1,
	flagged: 0,
	refused: 0,
	blocked: 0,
	failed: 0,
	aborted: 0,
	spentUsd: 1.5,
	runSpentUsd: 0.04,
	budgetUsd: 1.5,
	avgCostUsd: 0.04,
	projectedUsd: 1.58,
	concurrency: 4,
	startedAt: 1,
	finishing: false,
};

test("Fable 4: an align run (the paid pair check) decodes, so the panel shows its spend and Pause", () => {
	const event: NovelEvent = {
		type: "snapshot",
		activity: {
			kind: "run",
			runId: 3,
			command: "align",
			choice: { engine: "claude-api", model: "claude-haiku-5-5", effort: "low", thinking: "off" },
			snapshot,
			cacheShare: null,
			hasEstimate: false,
		},
	};
	expect(decodeEvent("snapshot", JSON.stringify(event))).toEqual(event);
});

describe("sseResponse", () => {
	test("hello is the first frame and every event parses back through decodeEvent", async () => {
		const { push, subscribe } = hub(hello);
		const abort = new AbortController();
		const response = sseResponse(subscribe, abort.signal, { heartbeatMs: 60_000 });
		expect(response.headers.get("content-type")).toStartWith("text/event-stream");
		const read = reader(response);
		const first = await read.next();
		expect(first[0]).toBe("event: hello");
		expect(decoded(first)).toEqual(hello);

		const events: NovelEvent[] = [
			{
				type: "snapshot",
				activity: {
					kind: "run",
					runId: 7,
					command: "translate",
					choice: {
						engine: "claude-api",
						model: "claude-sonnet-5-5",
						effort: "medium",
						thinking: "adaptive",
					},
					snapshot,
					cacheShare: 0.9,
					hasEstimate: false,
				},
			},
			{ type: "snapshot", activity: { kind: "task", command: "import", startedAt: 5 } },
			{
				type: "job",
				runId: 7,
				label: "ch 12",
				rawIndex: 12,
				result: { kind: "saved", mark: "flagged", costUsd: 0.03, costIsEstimate: true },
			},
			{
				type: "job",
				runId: 7,
				label: "ch 13",
				rawIndex: 13,
				result: { kind: "failed", message: "x" },
			},
			{ type: "notice", level: "warn", text: "37 chapters have no current prepass notes" },
			{
				type: "end",
				end: {
					command: "translate",
					runId: 7,
					at: 9,
					outcome: "paused",
					reason: {
						kind: "engine",
						error: "clearance-changed",
						message: "raw chapter 12 was flagged",
					},
					snapshot,
					failures: [{ label: "ch 13", message: "x" }],
					lines: [],
				},
			},
			{ type: "end", end: { command: "import", runId: null, at: 9, outcome: "done" } },
		];
		for (const event of events) {
			push(event);
			const lines = await read.next();
			expect(lines[0]).toBe(`event: ${event.type}`);
			expect(decoded(lines)).toEqual(event);
		}
		abort.abort();
	});

	test("the heartbeat comment arrives", async () => {
		const { subscribe } = hub(hello);
		const abort = new AbortController();
		const read = reader(sseResponse(subscribe, abort.signal, { heartbeatMs: 10 }));
		await read.next();
		expect(await read.next()).toEqual([": ping"]);
		abort.abort();
	});

	test("aborting the request removes the listener and ends the stream", async () => {
		const { listeners, subscribe } = hub(hello);
		const abort = new AbortController();
		const read = reader(sseResponse(subscribe, abort.signal, { heartbeatMs: 10 }));
		await read.next();
		expect(listeners.size).toBe(1);
		abort.abort();
		expect(listeners.size).toBe(0);
		for (;;) {
			const { done } = await read.stream.read();
			if (done) break;
		}
	});

	test("a client cancelling the stream removes the listener", async () => {
		const { listeners, subscribe } = hub(hello);
		const read = reader(sseResponse(subscribe, new AbortController().signal));
		await read.next();
		await read.stream.cancel();
		expect(listeners.size).toBe(0);
	});

	test("a manager's subscribe streams its hello with the server id", async () => {
		const runs = createRunManager({
			novelDir: () => "/nowhere",
			engines: () => (id) => ({ kind: "unavailable", id, reason: "none in this test" }),
			serverId: "server-1",
		});
		const abort = new AbortController();
		const read = reader(sseResponse((listener) => runs.subscribe("n", listener), abort.signal));
		expect(decoded(await read.next())).toEqual({
			type: "hello",
			serverId: "server-1",
			activity: null,
			last: null,
		});
		abort.abort();
	});
});

describe("decodeEvent", () => {
	test("refuses bad JSON, a mismatched type and a wrong shape", () => {
		expect(decodeEvent("hello", "{not json")).toBeNull();
		expect(decodeEvent("end", JSON.stringify(hello))).toBeNull();
		expect(decodeEvent("hello", JSON.stringify({ ...hello, serverId: 3 }))).toBeNull();
		const unknownEngine = {
			type: "snapshot",
			activity: {
				kind: "run",
				runId: 1,
				command: "translate",
				choice: { engine: "gemini-api", model: "x", effort: "medium", thinking: "off" },
				snapshot,
				cacheShare: null,
				hasEstimate: false,
			},
		};
		expect(decodeEvent("snapshot", JSON.stringify(unknownEngine))).toBeNull();
		const badState = { ...snapshot, state: { kind: "paused" } };
		const task = { kind: "task", command: "import", startedAt: 1 };
		expect(decodeEvent("snapshot", JSON.stringify({ type: "snapshot", activity: task }))).toEqual({
			type: "snapshot",
			activity: { kind: "task", command: "import", startedAt: 1 },
		});
		const end = {
			command: "translate",
			runId: 1,
			at: 1,
			outcome: "stopped",
			failures: [],
			lines: [],
		};
		expect(
			decodeEvent("end", JSON.stringify({ type: "end", end: { ...end, snapshot: badState } })),
		).toBeNull();
	});
});
