import { describe, expect, test } from "bun:test";
import {
	budgetLine,
	CHAPTER_FILTERS,
	chapterHeading,
	chaptersSummary,
	columnName,
	fanWithheldText,
	filterHint,
	inFilter,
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
	staleChapterText,
} from "./words-chapters.ts";

const row = (state: keyof typeof STATE_LABELS, extra = {}) => ({
	state,
	problems: 0,
	needsNotes: false,
	holdout: false,
	...extra,
});

describe("words for the chapter table", () => {
	test("every state is a filter, plus All; Pending also holds set-aside chapters", () => {
		expect(CHAPTER_FILTERS.map((f): string => f.id).sort()).toEqual(
			["all", ...Object.keys(STATE_LABELS).filter((state) => state !== "stale")].sort(),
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
		const one = redoFlaggedWords(1);
		expect(one.intro).toContain("sends the flagged chapter again");
		expect(one.start).toBe("Redo 1 chapter");
		const many = redoFlaggedWords(3);
		expect(many.intro).toContain("the 3 flagged chapters");
		// Only flagged chapters go: the Redo run selects nothing untranslated.
		expect(many.intro).toContain("Chapters not translated yet are left alone.");
		expect(sendToWords(8, "openai-api")).toEqual({
			title: "Send chapter 8 to openai-api",
			intro:
				"Tsuzuki sends chapter 8 once to openai-api. If it declines too, the chapter stays untranslated.",
			start: "Send to openai-api",
		});
	});

	test("the plan and the budget", () => {
		const sonnet = { engine: "claude-api", model: "claude-sonnet-5-5", effort: "medium" };
		const sol = { engine: "openai-api", model: "gpt-6.2-sol", effort: "high" };
		const routes = [{ route: [sonnet], chapters: 3 }];
		expect(planText({ jobs: 3, blocked: 0, estimateUsd: 0.108, routes })).toBe(
			"Sends 3 chapters, estimated $0.108, with claude-sonnet-5-5 on claude-api, medium effort.",
		);
		// U69: the fallback is named as what a refusal sends it to, and a refused chapter goes there alone.
		expect(
			planText({
				jobs: 3,
				blocked: 0,
				estimateUsd: 0.108,
				routes: [
					{ route: [sonnet, sol], chapters: 2 },
					{ route: [sol], chapters: 1 },
				],
			}),
		).toBe(
			"Sends 3 chapters, estimated $0.108, with claude-sonnet-5-5 on claude-api, medium effort, then gpt-6.2-sol on openai-api, high effort after a refusal for 2 chapters; gpt-6.2-sol on openai-api, high effort for 1 chapter.",
		);
		expect(planText({ jobs: 0, blocked: 0, estimateUsd: 0, routes: [] })).toContain(
			"nothing to send",
		);
		expect(planText({ jobs: 2, blocked: 1, estimateUsd: 0.072, routes })).toBe(
			"Sends 2 chapters, estimated $0.072, with claude-sonnet-5-5 on claude-api, medium effort. 1 chapter is recorded as blocked at no cost: the content check blocks it, so nothing is sent.",
		);
		// U69: with no usable engine the line says so, never "with ." at $0.00.
		const noEngine =
			"No engine can be used: claude-api is unavailable (no key). Set ANTHROPIC_API_KEY.";
		expect(
			planText({
				jobs: 3,
				blocked: 0,
				estimateUsd: 0,
				routes: [{ route: [], chapters: 3 }],
				noEngine,
			}),
		).toBe(noEngine);
		expect(planText({ jobs: 0, blocked: 2, estimateUsd: 0, routes: [] })).toBe(
			"Nothing is sent. 2 chapters are recorded as blocked at no cost: the content check blocks them, so nothing is sent.",
		);
		expect(budgetLine({ totalUsd: 14.82, hasEstimate: false, budgetUsd: null })).toBe(
			"No budget: this run can spend without a cap. $14.82 spent so far.",
		);
		expect(budgetLine({ totalUsd: 14.82, hasEstimate: true, budgetUsd: 60 })).toBe(
			"Budget $60.00 for this novel in total. ~$14.82 spent so far.",
		);
	});
});

describe("set-aside chapters and withheld fan text (U20, U21)", () => {
	test("a set-aside chapter is labelled, counted as pending and explained", () => {
		expect(STATE_LABELS.stale).toBe("set aside");
		expect(inFilter("stale", "pending")).toBe(true);
		expect(inFilter("pending", "pending")).toBe(true);
		expect(inFilter("stale", "done")).toBe(false);
		expect(inFilter("stale", "all")).toBe(true);
		expect(inFilter("done", "done")).toBe(true);
		expect(filterHint("pending")).toContain("set aside");
		expect(staleChapterText).toEqual({
			title: "Set aside until Translate runs again.",
			body: "This chapter was translated before the clearance changed, so its translation is not shown or put in the EPUB for now. The next translate run keeps it at no cost when what would be sent for it has not changed, and translates it again otherwise.",
		});
	});

	test("the fan text says why it is withheld: a blocked chapter, or a pair not checked yet", () => {
		expect(fanWithheldText("blocked")).toBe(
			"The fan translation is not shown here: its chapters also cover a raw chapter that is blocked, so they may hold that chapter's text.",
		);
		expect(fanWithheldText("unchecked")).toBe(
			"The fan translation shows once this chapter is checked. The prepass checks it.",
		);
	});
});
