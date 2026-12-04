import { describe, expect, test } from "bun:test";
import {
	budgetLine,
	CHAPTER_FILTERS,
	chapterHeading,
	chaptersSummary,
	columnName,
	filterHint,
	isChapterFilter,
	madeByText,
	missingText,
	noRowsText,
	planText,
	providerSaidText,
	redoFlaggedWords,
	redoOneWords,
	rowNote,
	STATE_LABELS,
	sendToWords,
} from "./words-chapters.ts";

const row = (state: keyof typeof STATE_LABELS, extra = {}) => ({
	state,
	problems: 0,
	needsNotes: false,
	holdout: false,
	...extra,
});

describe("words for the chapter table", () => {
	test("every state is a filter, plus All", () => {
		expect(CHAPTER_FILTERS.map((f): string => f.id).sort()).toEqual(
			["all", ...Object.keys(STATE_LABELS)].sort(),
		);
		expect(isChapterFilter("flagged")).toBe(true);
		expect(isChapterFilter("all")).toBe(true);
		expect(isChapterFilter("translated")).toBe(false);
		expect(isChapterFilter(3)).toBe(false);
	});

	test("row notes", () => {
		expect(rowNote(row("blocked"))).toBe("never sent");
		expect(rowNote(row("flagged", { problems: 2 }))).toBe("2 problems");
		expect(rowNote(row("flagged", { problems: 1 }))).toBe("1 problem");
		expect(rowNote(row("pending", { needsNotes: true }))).toBe("needs notes");
		expect(rowNote(row("fan", { holdout: true }))).toBe("held out for the eval");
		expect(rowNote(row("done"))).toBe("");
	});

	test("the summary under the heading", () => {
		expect(chaptersSummary([])).toBe("No raw chapters yet.");
		expect(chaptersSummary([{ state: "pending" }])).toBe("1 raw chapter.");
		expect(chaptersSummary([{ state: "fan" }, { state: "fan" }, { state: "done" }])).toBe(
			"3 raw chapters. The fan translation covers the first 2.",
		);
	});

	test("filter hints and empty tables", () => {
		expect(filterHint("blocked")).toContain("never sent to any model");
		expect(filterHint("all")).toBeNull();
		expect(noRowsText("flagged", "")).toBe("No chapter is flagged right now.");
		expect(noRowsText("all", "")).toContain("Import the raw novel first.");
		expect(noRowsText("fan", "")).toBe("No chapter is covered by the fan translation yet.");
		expect(noRowsText("done", "412")).toBe("No chapter matches “412”.");
	});
});

describe("words for the reader", () => {
	test("headings and columns", () => {
		expect(chapterHeading(1180)).toBe("Chapter 1,180");
		expect(columnName("raw", "zh")).toBe("Raw (Chinese)");
		expect(columnName("machine", "ko")).toBe("Machine translation");
		expect(columnName("machine", "ko", "eval")).toBe("Eval translation");
		expect(columnName("fan", "ja")).toBe("Fan translation");
	});

	test("who made a translation, and missing columns", () => {
		expect(
			madeByText({
				model: "claude-sonnet-5-5",
				engine: "claude-api",
				costUsd: 0.036,
				costIsEstimate: true,
			}),
		).toBe("claude-sonnet-5-5 on claude-api, ~$0.036");
		expect(missingText("machine", "translate")).toBe("Not translated yet.");
		expect(missingText("machine", "eval")).toBe("This chapter has no eval translation yet.");
		expect(missingText("fan", "translate")).toBe(
			"The fan translation does not cover this chapter.",
		);
		expect(providerSaidText("declined")).toBe("The provider said: “declined”");
	});
});

describe("words for the start dialogs", () => {
	test("redo one, redo all, send to", () => {
		expect(redoOneWords(413)).toEqual({
			title: "Redo chapter 413",
			intro: expect.stringContaining("sends chapter 413 again"),
			start: "Redo the chapter",
		});
		const one = redoFlaggedWords(1, 0);
		expect(one.intro).toContain("sends the flagged chapter again");
		expect(one.start).toBe("Redo 1 chapter");
		const many = redoFlaggedWords(3, 2);
		expect(many.intro).toContain("the 3 flagged chapters");
		expect(many.intro).toContain("2 chapters in between are not translated yet, so they go too.");
		expect(redoFlaggedWords(2, 1).intro).toContain(
			"1 chapter in between is not translated yet, so it goes too.",
		);
		expect(sendToWords(8, "openai-api")).toEqual({
			title: "Send chapter 8 to openai-api",
			intro:
				"Tsuzuki sends chapter 8 once to openai-api. If it declines too, the chapter stays untranslated.",
			start: "Send to openai-api",
		});
	});

	test("the plan and the budget", () => {
		const choice = { engine: "claude-api", model: "claude-sonnet-5-5", effort: "medium" };
		expect(planText({ jobs: 3, estimateUsd: 0.108, choice })).toBe(
			"3 chapters, estimated $0.108, with claude-sonnet-5-5 on claude-api, medium effort.",
		);
		expect(planText({ jobs: 0, estimateUsd: 0, choice })).toContain("nothing to send");
		expect(budgetLine({ totalUsd: 14.82, hasEstimate: false, budgetUsd: null })).toBe(
			"No budget: this run can spend without a cap. $14.82 spent so far.",
		);
		expect(budgetLine({ totalUsd: 14.82, hasEstimate: true, budgetUsd: 60 })).toBe(
			"Budget $60.00 for this novel in total. ~$14.82 spent so far.",
		);
	});
});
