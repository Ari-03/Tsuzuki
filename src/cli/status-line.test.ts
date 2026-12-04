import { describe, expect, test } from "bun:test";
import type { PauseReason, RunSnapshot, RunState } from "../core/run.ts";
import { createStatusWriter, renderStatus, type StatusView } from "./status-line.ts";

const snapshot = (state: RunState, over: Partial<RunSnapshot> = {}): RunSnapshot => ({
	state,
	total: 1180,
	pending: 764,
	inFlight: 4,
	done: 405,
	flagged: 3,
	refused: 0,
	blocked: 0,
	failed: 1,
	aborted: 0,
	spentUsd: 14.82,
	runSpentUsd: 10.5,
	budgetUsd: 60,
	avgCostUsd: 0.036,
	projectedUsd: 42.4,
	concurrency: 4,
	startedAt: 0,
	finishing: false,
	...over,
});

const view = (s: RunSnapshot, over: Partial<StatusView> = {}): StatusView => ({
	command: "translate",
	snapshot: s,
	engine: "claude-api",
	model: "claude-sonnet-5-5",
	effort: "medium",
	cacheShare: 0.91,
	hasEstimate: false,
	...over,
});

const WIDTH = 80;

describe("renderStatus", () => {
	test("running: progress, state, spend, projection and counts", () => {
		const lines = renderStatus(view(snapshot({ kind: "running" })), WIDTH);
		expect(lines).toHaveLength(5);
		// 405 done + 3 flagged are saved; the failed job does not count.
		expect(lines[0]).toContain("translate  ch 408 / 1,180");
		expect(lines[0]).toContain("34%");
		expect(lines[0]).toContain("running · 4 in flight");
		expect(lines[0]).toContain("█");
		expect(lines[1]).toBe("claude-api · claude-sonnet-5-5 · medium      cache 91%");
		expect(lines[2]).toBe("spent $14.82 of $60.00 · $0.036/chapter · est. total $42.40");
		expect(lines[3]).toBe("flagged 3 · refused 0 · blocked 0 · failed 1");
		expect(lines[4]).toContain("[p] pause");
		for (const line of lines) expect([...line].length).toBeLessThanOrEqual(WIDTH);
	});

	test("after a stop, aborted chapters do not count as through", () => {
		const s = snapshot(
			{ kind: "stopped" },
			{ total: 10, pending: 3, inFlight: 0, done: 5, flagged: 0, failed: 0, aborted: 2 },
		);
		const [first] = renderStatus(view(s), WIDTH);
		expect(first).toContain("ch 5 / 10");
		expect(first).toContain("50%");
	});

	test("draining shows pausing with the in-flight count and key hints", () => {
		const lines = renderStatus(
			view(snapshot({ kind: "draining", reason: { kind: "user" } }, { inFlight: 2 })),
			WIDTH,
		);
		expect(lines[0]).toContain("pausing · 2 in flight");
		expect(lines[4]).toContain("[r] resume");
	});

	test("while the step's finish runs the state says finishing", () => {
		const s = snapshot({ kind: "running" }, { inFlight: 0, pending: 0, finishing: true });
		expect(renderStatus(view(s), WIDTH)[0]).toContain("finishing");
	});

	const reasons: [PauseReason, RegExp][] = [
		[{ kind: "user" }, /^paused\. Press r to resume, s to quit\.$/],
		[
			{ kind: "budget", spentUsd: 59.9, budgetUsd: 60 },
			/^paused: budget reached \(\$60\.00\)\. Press b to raise it, r to resume, s to quit\.$/,
		],
		[
			{ kind: "engine", error: "credit-exhausted", message: "Your credit balance is too low" },
			/^paused: the provider says the API credit is used up; add credit \(Your credit balance is too low\)\./,
		],
		[
			{ kind: "engine", error: "spend-limit", message: "limit" },
			/^paused: the provider's spend limit was reached/,
		],
		[{ kind: "engine", error: "auth", message: "401" }, /^paused: the provider did not accept/],
		[
			{ kind: "failures", consecutive: 5, lastMessage: "socket hang up" },
			/^paused: 5 jobs failed in a row \(last error: socket hang up\)/,
		],
	];
	for (const [reason, pattern] of reasons) {
		test(`paused (${reason.kind}${reason.kind === "engine" ? ` ${reason.error}` : ""}) replaces the last line with the reason`, () => {
			const lines = renderStatus(view(snapshot({ kind: "paused", reason }, { inFlight: 0 })), 200);
			expect(lines[0]).toContain("paused");
			expect(lines[4]).toMatch(pattern);
			expect(lines[4]).not.toContain("[p] pause");
		});
	}

	test("finished: full bar, 100%, no budget", () => {
		const lines = renderStatus(
			view(
				snapshot(
					{ kind: "finished" },
					{ total: 10, pending: 0, inFlight: 0, done: 9, flagged: 1, failed: 0, budgetUsd: null },
				),
			),
			WIDTH,
		);
		expect(lines[0]).toContain("ch 10 / 10");
		expect(lines[0]).toContain("100%");
		expect(lines[0]).not.toContain("░");
		expect(lines[2]).toStartWith("spent $14.82 · ");
		expect(lines[3]).toBe("flagged 1 · refused 0 · blocked 0 · failed 0");
		expect(lines[4]).toBe("finished.");
	});

	test("~ before dollar amounts when any spend is an estimate", () => {
		const lines = renderStatus(view(snapshot({ kind: "running" }), { hasEstimate: true }), WIDTH);
		expect(lines[2]).toBe("spent ~$14.82 of $60.00 · ~$0.036/chapter · est. total ~$42.40");
	});

	test("fits narrow widths", () => {
		for (const width of [20, 40, 60]) {
			const lines = renderStatus(
				view(snapshot({ kind: "paused", reason: { kind: "user" } }, { inFlight: 0 })),
				width,
			);
			for (const line of lines) expect([...line].length).toBeLessThanOrEqual(width);
		}
	});

	test("no cache data yet shows a dash", () => {
		const lines = renderStatus(view(snapshot({ kind: "running" }), { cacheShare: null }), WIDTH);
		expect(lines[1]).toEndWith("cache –");
	});
});

describe("createStatusWriter", () => {
	test("without a TTY prints on state changes and every 10 finished jobs", () => {
		const out: string[] = [];
		const writer = createStatusWriter({
			write: (text) => out.push(text),
			isTty: false,
			columns: () => 80,
			view: (s) => view(s),
		});
		const at = (done: number, state: RunState = { kind: "running" }) =>
			snapshot(state, { total: 30, done, pending: 30 - done, inFlight: 0, flagged: 0, failed: 0 });
		writer.update(at(0));
		for (let done = 1; done <= 25; done++) writer.update(at(done));
		writer.update(at(25, { kind: "paused", reason: { kind: "user" } }));
		writer.close();
		expect(out).toHaveLength(4);
		expect(out[1]).toContain("10/30");
		expect(out[2]).toContain("20/30");
		expect(out[3]).toContain("paused");
	});

	test("on a TTY redraws in place", () => {
		const out: string[] = [];
		let now = 0;
		const writer = createStatusWriter({
			write: (text) => out.push(text),
			isTty: true,
			columns: () => 80,
			view: (s) => view(s),
			now: () => now,
		});
		writer.update(snapshot({ kind: "running" }));
		now = 300;
		writer.update(snapshot({ kind: "running" }));
		writer.close();
		expect(out[0]).not.toContain("\x1b[");
		expect(out[1]).toStartWith("\x1b[5A");
	});
});
