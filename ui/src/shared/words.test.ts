import { describe, expect, test } from "bun:test";
import type { LockStatus } from "../../../src/app/index.ts";
import type { PauseReason, RunSnapshot, RunState } from "../../../src/core/run.ts";
import { PAUSING_KINDS } from "../../../src/engines/engine.ts";
import type { RunEnd } from "./events.ts";
import {
	blockedText,
	cacheText,
	commandName,
	countsText,
	endText,
	feedLabel,
	flaggedText,
	jobText,
	lockText,
	modelText,
	notStartedText,
	parseBudget,
	pauseText,
	plural,
	problemText,
	progressOf,
	progressText,
	refusedText,
	sendToLabel,
	spendText,
	staleText,
	stateText,
	stopConfirmText,
	taskText,
	usd,
} from "./words.ts";

const snapshot = (state: RunState, extra: Partial<RunSnapshot> = {}): RunSnapshot => ({
	state,
	total: 10,
	pending: 4,
	inFlight: 2,
	done: 3,
	flagged: 1,
	refused: 0,
	blocked: 0,
	failed: 0,
	aborted: 0,
	spentUsd: 1.5,
	runSpentUsd: 0.5,
	budgetUsd: 60,
	avgCostUsd: 0.036,
	projectedUsd: 2,
	concurrency: 4,
	startedAt: 0,
	finishing: false,
	...extra,
});

// Phrases that would send the owner to a terminal.
const CLI = /tsuzuki (learn|prepass|translate|eval|import|align|export|init|status)|--[a-z]/;

describe("usd", () => {
	test("formats like the CLI, with ~ for an estimate", () => {
		expect(usd(14.82, false)).toBe("$14.82");
		expect(usd(0, false)).toBe("$0.00");
		expect(usd(0.0364, false)).toBe("$0.036");
		expect(usd(0.00412, false)).toBe("$0.0041");
		expect(usd(1234.5, false)).toBe("$1,234.50");
		expect(usd(14.82, true)).toBe("~$14.82");
	});

	test("every call says whether the amount is an estimate (U35)", () => {
		// @ts-expect-error: the estimate flag has no default.
		expect(usd(1)).toBe("$1.00");
	});
});

describe("plural and names", () => {
	test("counts with the right noun", () => {
		expect(plural(1, "chapter")).toBe("1 chapter");
		expect(plural(1204, "entry", "entries")).toBe("1,204 entries");
	});
	test("command names and task lines", () => {
		expect(commandName("translate")).toBe("Translate");
		expect(taskText("import")).toBe("Importing the files.");
		expect(taskText("align")).toBe("Pairing the chapters.");
		expect(taskText("export")).toBe("Building the EPUB.");
		expect(taskText("settings")).toBe("Saving the settings.");
		expect(taskText("glossary")).toBe("Saving the glossary.");
	});
});

describe("pauseText", () => {
	test("a user pause", () => {
		expect(pauseText({ kind: "user" })).toBe(
			"Paused. Everything that was in progress is saved. Resume when you are ready.",
		);
	});

	test("the budget, with both amounts", () => {
		expect(pauseText({ kind: "budget", spentUsd: 59.98, budgetUsd: 60 })).toBe(
			"Paused: the budget is reached ($59.98 spent of $60.00). Raise it to continue.",
		);
		// Spend priced in part by estimate carries the ~; the budget the owner typed never does.
		expect(pauseText({ kind: "budget", spentUsd: 59.98, budgetUsd: 60 }, "translate", true)).toBe(
			"Paused: the budget is reached (~$59.98 spent of $60.00). Raise it to continue.",
		);
	});

	test("each engine error that pauses a run, with the provider's message", () => {
		const texts = PAUSING_KINDS.map((error) =>
			pauseText({ kind: "engine", error, message: "the provider's words" }),
		);
		for (const text of texts) {
			expect(text).toStartWith("Paused");
			expect(text).toContain("the provider's words");
			expect(text).not.toMatch(CLI);
		}
		expect(new Set(texts).size).toBe(PAUSING_KINDS.length);
		expect(
			pauseText({
				kind: "engine",
				error: "credit-exhausted",
				message: "credit balance is too low",
			}),
		).toBe(
			"Paused: the provider says the account is out of credit (credit balance is too low). Top up, then resume. If it pauses again, stop and start the run again.",
		);
		expect(pauseText({ kind: "engine", error: "spend-limit", message: "limit" })).toContain(
			"spend limit",
		);
		expect(pauseText({ kind: "engine", error: "auth", message: "bad key" })).toContain("sign-in");
		expect(
			pauseText({
				kind: "engine",
				error: "clearance-changed",
				message: "raw chapter 12 was flagged",
			}),
		).toContain("set aside");
	});

	test("another engine error, should one ever pause", () => {
		expect(pauseText({ kind: "engine", error: "overloaded", message: "busy" })).toBe(
			"Paused: the provider had a problem (busy). Resume to try again.",
		);
	});

	test("a failure streak names the unit of the command", () => {
		const reason: PauseReason = { kind: "failures", consecutive: 5, lastMessage: "timeout" };
		expect(pauseText(reason)).toBe(
			"Paused: 5 chapters failed in a row. The last error was: timeout. Resume to try again, or stop.",
		);
		expect(pauseText(reason, "learn")).toContain("5 pairs failed");
	});
});

describe("stateText", () => {
	test("each state", () => {
		expect(stateText(snapshot({ kind: "idle" }))).toBe("Starting");
		expect(stateText(snapshot({ kind: "running" }))).toBe("Running, 2 chapters in progress");
		expect(stateText(snapshot({ kind: "running" }, { inFlight: 0 }))).toBe("Running");
		// The controller says when the step's paid finishing calls go: learn's style and voices, the eval judge.
		expect(
			stateText(
				snapshot({ kind: "running" }, { inFlight: 0, pending: 0, finishing: true }),
				"eval",
			),
		).toBe("Finishing");
	});

	test("Finishing comes from the snapshot, not from the counts (U26)", () => {
		// Every job settled but no finishing call is going yet: still running.
		expect(stateText(snapshot({ kind: "running" }, { inFlight: 0, pending: 0 }), "eval")).toBe(
			"Running",
		);
		// A finishing call that outlives a pause press: the panel still says so.
		expect(
			stateText(
				snapshot(
					{ kind: "draining", reason: { kind: "user" } },
					{ inFlight: 0, pending: 0, finishing: true },
				),
				"learn",
			),
		).toBe("Finishing");
		expect(stateText(snapshot({ kind: "draining", reason: { kind: "user" } }))).toBe(
			"Pausing: 2 chapters are finishing",
		);
		expect(
			stateText(snapshot({ kind: "draining", reason: { kind: "user" } }, { inFlight: 1 }), "learn"),
		).toBe("Pausing: 1 pair is finishing");
		expect(stateText(snapshot({ kind: "paused", reason: { kind: "user" } }))).toBe("Paused");
		expect(stateText(snapshot({ kind: "stopping" }))).toBe("Stopping");
		expect(stateText(snapshot({ kind: "stopped" }))).toBe("Stopped");
		expect(stateText(snapshot({ kind: "finished" }))).toBe("Finished");
	});
});

describe("countsText and jobText", () => {
	test("the four counts, and cut-off chapters only when there are some", () => {
		expect(countsText(snapshot({ kind: "running" }, { failed: 1 }))).toBe(
			"1 flagged, 0 refused, 0 blocked, 1 failed",
		);
		expect(countsText(snapshot({ kind: "stopped" }, { aborted: 2 }))).toBe(
			"1 flagged, 0 refused, 0 blocked, 0 failed, 2 cut off",
		);
	});

	test("each job outcome", () => {
		expect(jobText({ kind: "saved", mark: "done", costUsd: 0.034, costIsEstimate: false })).toBe(
			"done, $0.034",
		);
		expect(jobText({ kind: "saved", mark: "flagged", costUsd: 0.036, costIsEstimate: false })).toBe(
			"flagged by the checks, $0.036",
		);
		expect(jobText({ kind: "saved", mark: "refused", costUsd: 0.01, costIsEstimate: false })).toBe(
			"declined by the provider",
		);
		expect(jobText({ kind: "saved", mark: "blocked", costUsd: 0, costIsEstimate: false })).toBe(
			"blocked, never sent",
		);
		expect(jobText({ kind: "failed", message: "timeout" })).toBe("failed: timeout");
	});

	test("a job priced by estimate shows ~ (U35)", () => {
		expect(jobText({ kind: "saved", mark: "done", costUsd: 0.034, costIsEstimate: true })).toBe(
			"done, ~$0.034",
		);
		expect(jobText({ kind: "saved", mark: "flagged", costUsd: 0.036, costIsEstimate: true })).toBe(
			"flagged by the checks, ~$0.036",
		);
	});
});

describe("endText", () => {
	const base = { command: "translate", runId: 4, at: 0 };
	const lines: string[] = [];

	test("finished, with and without failures", () => {
		const end: RunEnd = {
			...base,
			outcome: "finished",
			snapshot: snapshot({ kind: "finished" }),
			failures: [],
			lines,
		};
		expect(endText(end)).toBe("Translate finished. 4 chapters saved.");
		expect(endText({ ...end, failures: [{ label: "ch 9", message: "x" }] })).toBe(
			"Translate finished. 4 chapters saved. 1 chapter failed and will be tried again the next time this step runs.",
		);
	});

	test("finished with nothing new to send", () => {
		const end: RunEnd = {
			...base,
			command: "eval",
			outcome: "finished",
			snapshot: snapshot({ kind: "finished" }, { done: 0, flagged: 0 }),
			failures: [],
			lines,
		};
		expect(endText(end)).toBe(
			"Eval finished. Everything was already done, so nothing new was sent.",
		);
	});

	test("stopped, saying what was cut off and may be billed", () => {
		const end: RunEnd = {
			...base,
			outcome: "stopped",
			snapshot: snapshot({ kind: "stopped" }, { aborted: 2 }),
			failures: [],
			lines,
		};
		expect(endText(end)).toBe(
			"Stopped. 2 chapters were cut off; the provider may still bill them.",
		);
		expect(endText({ ...end, snapshot: snapshot({ kind: "stopped" }, { aborted: 1 }) })).toBe(
			"Stopped. 1 chapter was cut off; the provider may still bill it.",
		);
		expect(endText({ ...end, snapshot: snapshot({ kind: "stopped" }) })).toBe(
			"Stopped. Everything finished before the stop is saved.",
		);
	});

	test("paused for a clearance change, and paused on shutdown", () => {
		const clearance: RunEnd = {
			...base,
			outcome: "paused",
			reason: {
				kind: "engine",
				error: "clearance-changed",
				message: "raw chapter 12 was flagged for sexual content involving minors",
			},
			snapshot: snapshot({ kind: "paused", reason: { kind: "user" } }),
			failures: [],
			lines,
		};
		expect(endText(clearance)).toBe(
			"Translate is paused: raw chapter 12 was flagged for sexual content involving minors. What Tsuzuki learned before that is set aside and has to be rebuilt first. The pipeline page shows the steps.",
		);
		expect(endText({ ...clearance, reason: { kind: "user" } })).toContain(
			"while Tsuzuki was closing",
		);
	});

	test("a task, and an error", () => {
		expect(endText({ command: "import", runId: null, at: 0, outcome: "done" })).toBe(
			"Import finished.",
		);
		expect(endText({ ...base, outcome: "error", message: "disk full", failures: [] })).toBe(
			"Translate stopped because of an error: disk full",
		);
	});
});

describe("chapter explanations", () => {
	test("both blocked reasons", () => {
		const minors = blockedText("minors-in-sexual-content");
		expect(minors.title).toBe("Not translated.");
		expect(minors.body).toContain("sexual content involving minors");
		expect(minors.body).toContain("never sends such a chapter to any model");
		const refused = blockedText("content-check-refused");
		expect(refused.body).toBe(
			"The model refused to check this chapter, so Tsuzuki cannot tell whether it is safe to send. It is treated as blocked and is never sent.",
		);
	});

	test("a declined chapter, with and without a provider to try", () => {
		expect(refusedText({ refusedBy: ["claude-api"], sendTo: ["openai-api"] }).body).toBe(
			"claude-api declined this chapter. This is the provider's content policy, not a Tsuzuki rule. You can send it once to a provider that has not refused it yet.",
		);
		const none = refusedText({ refusedBy: ["claude-api", "openai-api"], sendTo: [] });
		expect(none.body).toStartWith("claude-api and openai-api declined");
		expect(none.body).toContain("stays untranslated");
		expect(sendToLabel("openai-api")).toBe("Send to openai-api…");
	});

	test("a flagged chapter", () => {
		expect(flaggedText(2)).toBe("Translated, but the automatic checks found 2 problems.");
		expect(flaggedText(1)).toBe("Translated, but the automatic checks found 1 problem.");
		expect(flaggedText(0)).toBe("Translated, but the automatic checks flagged it.");
	});
});

describe("staleText for each clearance reason", () => {
	test("one chapter flagged for minors", () => {
		const text = staleText("raw chapter 212 was flagged for sexual content involving minors");
		expect(text.cause).toBe(
			"Raw chapter 212 was flagged for sexual content involving minors. It will not be sent or translated.",
		);
		expect(text.detail).toContain("while that chapter counted as clean");
		expect(text.detail).toContain("costs little or nothing");
	});

	test("several chapters flagged for minors", () => {
		const text = staleText("raw chapters 3, 5 were flagged for sexual content involving minors");
		expect(text.cause).toBe(
			"Raw chapters 3, 5 were flagged for sexual content involving minors. They will not be sent or translated.",
		);
		expect(text.detail).toContain("those chapters");
	});

	test("a refused content check", () => {
		expect(staleText("the content check of raw chapter 7 was refused").cause).toBe(
			"The content check of raw chapter 7 was refused, so Tsuzuki cannot tell whether it is safe. It will not be sent or translated.",
		);
		expect(staleText("the content check of raw chapters 7, 8 was refused").cause).toContain(
			"whether they are safe. They will not",
		);
	});

	test("the other causes", () => {
		const causes = {
			"raw chapters were reimported with changed text":
				"Raw chapters were imported again with changed text.",
			"human chapters were reimported with changed text":
				"Fan-translated chapters were imported again with changed text.",
			"the alignment changed": "The pairing of raw and fan-translated chapters changed.",
			"the holdout changed": "The chapters held out for the eval changed.",
			"this novel folder was last used by an older Tsuzuki":
				"This novel folder was last used by an older version of Tsuzuki.",
			"raw chapters with the same text as a blocked chapter were flagged":
				"Raw chapters with the same text as a blocked chapter were flagged too. They will not be sent or translated.",
			"the clearance changed": "The clearance changed.",
		};
		for (const [reason, cause] of Object.entries(causes)) {
			const text = staleText(reason);
			expect(text.cause).toBe(cause);
			expect(text.detail).toContain("set aside");
			expect(text.detail).not.toMatch(CLI);
		}
	});
});

describe("lockText", () => {
	const startedAt = new Date(2026, 11, 4, 9, 10).toISOString();
	const lock = (extra: Partial<LockStatus>): LockStatus => ({
		pid: 1234,
		command: "translate",
		startedAt,
		alive: true,
		own: false,
		...extra,
	});

	test("a live terminal command", () => {
		expect(lockText(lock({}), true)).toBe(
			"A terminal command (translate, started 09:10) is using this novel. You can read everything here. Starting anything has to wait until it is done.",
		);
	});

	test("another web UI", () => {
		expect(lockText(lock({ command: "translate from the web UI" }), true)).toStartWith(
			"Another Tsuzuki window (translate, started 09:10) is using this novel.",
		);
	});

	test("no banner for no lock, a dead process or this server", () => {
		expect(lockText(null)).toBeNull();
		expect(lockText(lock({ alive: false }))).toBeNull();
		expect(lockText(lock({ own: true }))).toBeNull();
	});

	test("the server render leaves the clock time out", () => {
		expect(lockText(lock({}))).toStartWith("A terminal command (translate) is using this novel.");
	});

	test("an unreadable start time is left out", () => {
		expect(lockText(lock({ startedAt: "" }), true)).toStartWith(
			"A terminal command (translate) is using this novel.",
		);
	});
});

describe("library card", () => {
	test("progress, the not-started hint and spend", () => {
		expect(progressText({ translated: 302, total: 769 })).toBe("302 of 769 chapters translated");
		expect(notStartedText({ raw: 0, human: 0 })).toBe("Not started: import the raw novel.");
		expect(notStartedText({ raw: 551, human: 0 })).toBe("Not started: import the fan translation.");
		expect(notStartedText({ raw: 551, human: 120 })).toBeNull();
		expect(spendText({ totalUsd: 14.82, hasEstimate: false, budgetUsd: 60 })).toBe(
			"$14.82 of $60.00",
		);
		expect(spendText({ totalUsd: 0, hasEstimate: true, budgetUsd: null })).toBe(
			"~$0.00 spent, no budget",
		);
	});
});

describe("problemText", () => {
	test("the server's sentence, the first validation message, or a fallback", () => {
		expect(problemText(new Error('There is no novel "x" in the library folder.'))).toBe(
			'There is no novel "x" in the library folder.',
		);
		const issues = JSON.stringify([
			{ code: "custom", message: "Use letters and digits.", path: [] },
		]);
		expect(problemText(new Error(issues))).toBe("Use letters and digits.");
		expect(problemText(null)).toBe("Something went wrong. Try again.");
	});
});

describe("run panel lines", () => {
	test("model, cache, progress and feed labels", () => {
		expect(modelText({ engine: "claude-api", model: "claude-sonnet-5-5", effort: "medium" })).toBe(
			"claude-sonnet-5-5 on claude-api, medium effort",
		);
		expect(cacheText(null)).toBe("–");
		expect(cacheText(0.912)).toBe("91%");
		expect(progressOf(snapshot({ kind: "running" }), "translate")).toBe("4 of 10 chapters");
		expect(progressOf(snapshot({ kind: "running" }), "learn")).toBe("4 of 10 pairs");
		expect(feedLabel("ch 412", 412)).toBe("Chapter 412");
		expect(feedLabel("raw 1-2 = human 1-2", null)).toBe("raw 1-2 = human 1-2");
	});

	test("the stop question", () => {
		const running = { kind: "running" } as const;
		expect(stopConfirmText(snapshot(running, { inFlight: 3 }))).toBe(
			"3 chapters are in progress. Stopping cuts them off, and the provider may still bill them. Everything already saved stays saved.",
		);
		expect(stopConfirmText(snapshot(running, { inFlight: 1 }))).toStartWith(
			"1 chapter is in progress. Stopping cuts it off",
		);
		// Jobs still queued, none in flight: Stop goes at once.
		expect(stopConfirmText(snapshot(running, { inFlight: 0 }))).toBeNull();
		// The finishing calls are paid work in progress, so Stop still asks.
		expect(
			stopConfirmText(snapshot(running, { inFlight: 0, pending: 0, finishing: true }), "learn"),
		).toStartWith("The run's last paid calls are in progress.");
		// Nothing queued, nothing in flight and no finishing call: Stop goes at once.
		expect(stopConfirmText(snapshot(running, { inFlight: 0, pending: 0 }), "learn")).toBeNull();
	});

	test("the budget field", () => {
		expect(parseBudget("60")).toEqual({ budgetUsd: 60 });
		expect(parseBudget(" $12.50 ")).toEqual({ budgetUsd: 12.5 });
		expect(parseBudget("")).toEqual({ budgetUsd: null });
		expect(parseBudget("lots")).toEqual({
			error: "Enter an amount in dollars, like 60, or leave it empty for no cap.",
		});
		expect(parseBudget("-5")).toHaveProperty("error");
	});
});
