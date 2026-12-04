import { describe, expect, test } from "bun:test";
import type { RunSnapshot } from "../../../src/core/run.ts";
import {
	alignBlockedText,
	alignSummaryText,
	confidenceText,
	emptyFilterText,
	fixSavedText,
	noAlignmentText,
	parseFix,
	rangeText,
	verifyConfirmText,
	verifyResultText,
	verifyUnavailableText,
} from "./words-align.ts";

// A finished run's numbers; `verifyResultText` reads none of them.
const runSnapshot = (): RunSnapshot => ({
	state: { kind: "finished" },
	total: 3,
	pending: 0,
	inFlight: 0,
	done: 3,
	flagged: 0,
	refused: 0,
	blocked: 0,
	failed: 0,
	aborted: 0,
	spentUsd: 0.01,
	runSpentUsd: 0.01,
	budgetUsd: null,
	avgCostUsd: 0.003,
	projectedUsd: 0.01,
	concurrency: 4,
	startedAt: 0,
	finishing: false,
});

const fields = (rawFrom: string, rawTo: string, humanFrom: string, humanTo: string) => ({
	rawFrom,
	rawTo,
	humanFrom,
	humanTo,
});
const chapters = { raw: 30, human: 10 };

describe("words-align", () => {
	test("rangeText and confidenceText", () => {
		expect(rangeText(null)).toBe("–");
		expect(rangeText({ from: 112, to: 112 })).toBe("112");
		expect(rangeText({ from: 1118, to: 1119 })).toBe("1,118–1,119");
		expect(confidenceText(0.414)).toBe("41%");
	});

	test("alignSummaryText", () => {
		expect(alignSummaryText({ pairs: 409, firstUntranslated: 412 })).toBe(
			"409 pairs. Translation starts at raw chapter 412.",
		);
	});

	test("emptyFilterText and noAlignmentText", () => {
		expect(emptyFilterText("weak")).toMatch(/No low-confidence pairs/);
		expect(emptyFilterText("unpaired")).toBe("Every chapter has a match.");
		expect(emptyFilterText("all")).toBe("Nothing is paired yet.");
		expect(noAlignmentText({ raw: 3, human: 0 })).toMatch(/^Import both/);
		expect(noAlignmentText({ raw: 3, human: 2 })).toMatch(/not paired yet/);
	});

	test("parseFix reads the four numbers; an empty 'to' is the same chapter", () => {
		expect(parseFix(fields("3", "", "3", "4"), chapters)).toEqual({
			raw: { from: 3, to: 3 },
			human: { from: 3, to: 4 },
		});
		expect(parseFix(fields("", "", "3", "3"), chapters)).toEqual({
			error: "Enter whole chapter numbers for the raw novel.",
		});
		expect(parseFix(fields("3", "3", "2.5", ""), chapters)).toEqual({
			error: "Enter whole chapter numbers for the fan translation.",
		});
		expect(parseFix(fields("3", "3", "9", "11"), chapters)).toEqual({
			error: "The fan translation has chapters 1 to 10.",
		});
		expect(parseFix(fields("5", "4", "1", "1"), chapters)).toEqual({
			error: "The raw novel range has to start before it ends.",
		});
	});

	test("fixSavedText says set by hand, singular and plural", () => {
		expect(fixSavedText({ raw: { from: 3, to: 3 }, human: { from: 3, to: 4 } })).toMatch(
			/^Saved\. Raw chapter 3 is now paired with fan-translated chapters 3–4, set by hand\./,
		);
		expect(fixSavedText({ raw: { from: 3, to: 4 }, human: { from: 5, to: 5 } })).toMatch(
			/^Saved\. Raw chapters 3–4 are now paired with fan-translated chapter 5,/,
		);
	});

	test("verifyConfirmText names the model and the money", () => {
		const withBudget = verifyConfirmText({
			weak: 6,
			model: "claude-haiku-5-5",
			spend: { totalUsd: 14.82, hasEstimate: false, budgetUsd: 60 },
		});
		expect(withBudget.what).toMatch(/claude-haiku-5-5\) reads the 6 low-confidence pairs/);
		expect(withBudget.money).toBe(
			"Spent so far: $14.82 of the $60.00 budget. The check pauses when the budget is reached.",
		);
		const none = verifyConfirmText({
			weak: 0,
			model: "m",
			spend: { totalUsd: 0.5, hasEstimate: true, budgetUsd: null },
		});
		expect(none.what).toMatch(/reads the last pair and/);
		expect(none.money).toBe(
			"No budget: this check can spend without a cap. Spent so far: ~$0.500.",
		);
	});

	test("verifyResultText covers each way the check's run ends", () => {
		const snapshot = runSnapshot();
		const base = { command: "align", runId: 4, at: 0, snapshot, failures: [], lines: [] };
		expect(verifyResultText({ ...base, outcome: "finished" }, 1)).toBe(
			"1 pair is now marked as checked.",
		);
		expect(verifyResultText({ ...base, outcome: "finished" }, 0)).toBe(
			"No pair was newly marked as checked.",
		);
		expect(verifyResultText({ ...base, outcome: "stopped" }, 2)).toMatch(
			/^Stopped\. The pairing is saved.* 2 pairs are now marked as checked\.$/,
		);
		const clearance = {
			...base,
			outcome: "paused",
			reason: { kind: "engine", error: "clearance-changed", message: "" },
		} as const;
		expect(verifyResultText(clearance, 0)).toMatch(/flagged a chapter, so checking stopped/);
		expect(
			verifyResultText(
				{ command: "align", runId: 4, at: 0, outcome: "error", message: "x", failures: [] },
				0,
			),
		).toMatch(/ended with an error/);
	});

	test("alignBlockedText and verifyUnavailableText", () => {
		expect(alignBlockedText({ busy: false, busyElsewhere: false })).toBeNull();
		expect(alignBlockedText({ busy: true, busyElsewhere: false })).toMatch(/work above/);
		expect(alignBlockedText({ busy: true, busyElsewhere: true })).toMatch(/other command/);
		expect(verifyUnavailableText("openai-api", "OPENAI_API_KEY is not set")).toBe(
			"The cheap model runs on openai-api, which is not available: OPENAI_API_KEY is not set. The Settings page says how to set it up.",
		);
	});
});
