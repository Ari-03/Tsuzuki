import { describe, expect, test } from "bun:test";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { RunController, RunSnapshot } from "../core/run.ts";
import { attachControls } from "./controls.ts";

type Call = [method: string, ...args: (number | null)[]];

// A controller that records calls and reports a fixed in-flight count.
function stub(
	inFlight: number,
	finishing = false,
	state: RunSnapshot["state"] = { kind: "running" },
) {
	const calls: Call[] = [];
	const snapshot: RunSnapshot = {
		state,
		total: 10,
		pending: 5,
		inFlight,
		done: 5,
		flagged: 0,
		refused: 0,
		blocked: 0,
		failed: 0,
		aborted: 0,
		spentUsd: 1,
		runSpentUsd: 1,
		budgetUsd: null,
		avgCostUsd: 0.2,
		projectedUsd: 2,
		concurrency: 4,
		startedAt: 0,
		finishing,
	};
	const controller: RunController = {
		start: async () => snapshot,
		pause: () => calls.push(["pause"]),
		resume: () => calls.push(["resume"]),
		stop: () => calls.push(["stop"]),
		setBudget: (usd) => calls.push(["setBudget", usd]),
		setConcurrency: (n) => calls.push(["setConcurrency", n]),
		snapshot: () => snapshot,
		subscribe: () => () => {},
	};
	return { controller, calls };
}

function keys(
	inFlight = 0,
	setBudget?: RunController["setBudget"],
	finishing = false,
	state?: RunSnapshot["state"],
) {
	const { controller: base, calls } = stub(inFlight, finishing, state);
	const controller = setBudget ? { ...base, setBudget } : base;
	const input = new PassThrough();
	const raw: boolean[] = [];
	const messages: (string | null)[] = [];
	const tty = Object.assign(input, { setRawMode: (mode: boolean) => raw.push(mode) });
	const detach = attachControls(controller, tty, {
		isTty: true,
		onMessage: (m) => messages.push(m),
	});
	const press = async (text: string) => {
		input.write(text);
		await Bun.sleep(0);
	};
	return { calls, press, detach, raw, messages };
}

describe("attachControls with a TTY", () => {
	test("p pauses, r resumes, + and - change concurrency", async () => {
		const { calls, press, detach } = keys();
		await press("p");
		await press("r");
		await press("+");
		await press("-");
		detach();
		expect(calls).toEqual([["pause"], ["resume"], ["setConcurrency", 5], ["setConcurrency", 3]]);
	});

	test("b then 60 and Enter sets the budget; Esc cancels", async () => {
		const { calls, press, detach, messages } = keys();
		await press("b");
		await press("60");
		await press("\r");
		await press("b");
		await press("9");
		await press("\x1b");
		detach();
		expect(calls).toEqual([["setBudget", 60]]);
		expect(messages.at(-1)).toBeNull();
	});

	test("a budget that cannot be saved is shown, not thrown, and the next key clears it", async () => {
		const { calls, press, detach, messages } = keys(0, () => {
			throw new Error("Could not write tsuzuki.json: no space left on device.");
		});
		await press("b");
		await press("60");
		await press("\r");
		expect(messages.at(-1)).toBe(
			"The budget was not changed: Could not write tsuzuki.json: no space left on device.",
		);
		await press("p");
		detach();
		expect(messages.at(-1)).toBeNull();
		expect(calls).toEqual([["pause"]]);
	});

	test("s with jobs in flight needs a second s", async () => {
		const { calls, press, detach } = keys(3);
		await press("s");
		expect(calls).toEqual([]);
		await press("x");
		await press("s");
		expect(calls).toEqual([]);
		await press("s");
		detach();
		expect(calls).toEqual([["stop"]]);
	});

	test("s while the run is finishing asks first; the second s stops", async () => {
		const { calls, press, detach, messages } = keys(0, undefined, true);
		await press("s");
		expect(calls).toEqual([]);
		expect(messages.at(-1)).toContain("press s again");
		await press("s");
		detach();
		expect(calls).toEqual([["stop"]]);
	});

	test("U57: s on a paused run stops at once: the jobs it holds send nothing more", async () => {
		const { calls, press, detach } = keys(2, undefined, true, {
			kind: "paused",
			reason: { kind: "user" },
		});
		await press("s");
		detach();
		expect(calls).toEqual([["stop"]]);
	});

	test("s with nothing in flight stops at once", async () => {
		const { calls, press, detach } = keys(0);
		await press("s");
		detach();
		expect(calls).toEqual([["stop"]]);
	});

	test("Ctrl-C once pauses, twice stops", async () => {
		const { calls, press, detach } = keys(2);
		await press("\x03");
		expect(calls).toEqual([["pause"]]);
		await press("\x03");
		detach();
		expect(calls).toEqual([["pause"], ["stop"]]);
	});

	test("raw mode is turned on and restored on detach", () => {
		const { detach, raw } = keys();
		detach();
		expect(raw).toEqual([true, false]);
	});
});

describe("attachControls without a TTY", () => {
	test("SIGINT once pauses, twice stops, and detach removes the handler", () => {
		const { controller, calls } = stub(1);
		const signals = new EventEmitter();
		const detach = attachControls(controller, new PassThrough(), { isTty: false, signals });
		signals.emit("SIGINT");
		signals.emit("SIGINT");
		detach();
		signals.emit("SIGINT");
		expect(calls).toEqual([["pause"], ["stop"]]);
		expect(signals.listenerCount("SIGINT")).toBe(0);
	});
});
