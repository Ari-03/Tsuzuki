// The glossary and eval pages' sentences: each function, and the rule that no
// owner-facing sentence names a CLI command.

import { describe, expect, test } from "bun:test";
import {
	budgetLine,
	chapterLink,
	dateText,
	EVAL_INTRO,
	evalPlanText,
	JUDGE_HINT,
	judgePlanText,
	LEARN_FIRST_TEXT,
	modelsText,
	NO_REPORTS_TEXT,
	needsNotesText,
	ranText,
	reportName,
	reportWhen,
	SIDE_BY_SIDE_HINT,
	staleReportText,
} from "./words-eval.ts";
import {
	aliasText,
	EMPTY_TAB_TEXT,
	exampleLabel,
	GLOSSARY_INTRO,
	NO_MATCH_TEXT,
	NOT_LEARNED_TEXT,
	STATUS_HINTS,
	seenText,
	shownText,
	staleBundleText,
	TAB_INTROS,
} from "./words-glossary.ts";

describe("glossary words", () => {
	test("shownText counts entries, and says what is filtered out", () => {
		expect(shownText(1204, 1204)).toBe("1,204 entries");
		expect(shownText(1, 1)).toBe("1 entry");
		expect(shownText(12, 1204)).toBe("Showing 12 of 1,204 entries");
	});

	test("seen, aliases and example labels", () => {
		expect(seenText(1)).toBe("1 chapter");
		expect(seenText(402)).toBe("402 chapters");
		expect(aliasText(["小明", "明哥"])).toBe("Also written 小明, 明哥");
		expect(exampleLabel(12)).toBe("From raw chapter 12");
	});

	test("an out-of-date bundle says why, in the clearance card's words", () => {
		expect(staleBundleText("the alignment changed")).toBe(
			"The pairing of raw and fan-translated chapters changed. Until Learn runs again, only the terms you set are shown here, and new chapters are not translated with the rest.",
		);
		expect(
			staleBundleText("raw chapter 212 was flagged for sexual content involving minors"),
		).toStartWith("Raw chapter 212 was flagged for sexual content involving minors.");
	});
});

describe("eval words", () => {
	test("dateText is local, padded and stable", () => {
		const at = new Date(2026, 11, 4, 9, 5);
		expect(dateText(at.toISOString())).toBe("4 Dec 2026, 09:05");
		expect(dateText("not a date")).toBeNull();
	});

	test("reportWhen adds the outcome only when the run did not finish", () => {
		const startedAt = new Date(2026, 0, 2, 14, 30).toISOString();
		expect(reportWhen({ startedAt, outcome: "finished" })).toBe("2 Jan 2026, 14:30");
		expect(reportWhen({ startedAt, outcome: null })).toBe("2 Jan 2026, 14:30");
		expect(reportWhen({ startedAt, outcome: "stopped" })).toBe("2 Jan 2026, 14:30 (stopped)");
		expect(reportName(9)).toBe("Run 9");
		expect(ranText("2 Jan 2026, 14:30")).toBe("Ran 2 Jan 2026, 14:30.");
		expect(chapterLink(1180)).toBe("Chapter 1,180");
	});

	test("staleReportText says why only the numbers are shown", () => {
		expect(staleReportText("the alignment changed")).toBe(
			"The pairing of raw and fan-translated chapters changed. This report was written before that, so only its numbers are shown. Run the eval again to read its chapters and findings.",
		);
	});

	test("evalPlanText for chapters to send and for none", () => {
		expect(evalPlanText({ jobs: 8, blocked: 0, estimateUsd: 0.29 })).toBe(
			"This sends 8 held-out chapters. Estimated cost: $0.290, a rough guess until the first chapters finish.",
		);
		expect(evalPlanText({ jobs: 1, blocked: 0, estimateUsd: 0.036 })).toStartWith(
			"This sends 1 held-out chapter.",
		);
		expect(evalPlanText({ jobs: 0, blocked: 0, estimateUsd: 0 })).toStartWith(
			"Every held-out chapter already has an eval translation",
		);
		expect(evalPlanText({ jobs: 1, blocked: 1, estimateUsd: 0.036 })).toBe(
			"This sends 1 held-out chapter, estimated $0.036. 1 chapter is recorded as blocked at no cost: the content check blocks it, so nothing is sent.",
		);
	});

	test("budgetLine warns without a budget", () => {
		expect(budgetLine({ totalUsd: 1.5, hasEstimate: false, budgetUsd: null })).toBe(
			"No budget: this run can spend without a cap.",
		);
		expect(budgetLine({ totalUsd: 14.82, hasEstimate: false, budgetUsd: 60 })).toBe(
			"Budget: $60.00 for this novel in total, $14.82 spent so far.",
		);
	});

	test("budgetLine marks spend priced by estimate (U35)", () => {
		expect(budgetLine({ totalUsd: 14.82, hasEstimate: true, budgetUsd: 60 })).toBe(
			"Budget: $60.00 for this novel in total, ~$14.82 spent so far.",
		);
	});

	test("judgePlanText tells no group scorable yet from all already scored (U30)", () => {
		expect(judgePlanText({ calls: 0, estimateUsd: 0, groups: { eligible: 0, scored: 0 } })).toBe(
			"No held-out chapter can be scored yet: each needs its eval translation first, so the second model is not asked.",
		);
		expect(judgePlanText({ calls: 0, estimateUsd: 0, groups: { eligible: 3, scored: 3 } })).toBe(
			"The second model has already scored these chapters, so it is not asked again.",
		);
		expect(judgePlanText({ calls: 2, estimateUsd: 0.05, groups: { eligible: 3, scored: 1 } })).toBe(
			"Scoring sends 2 requests to the second model, estimated $0.050 more.",
		);
	});

	test("needsNotesText, singular and plural", () => {
		expect(needsNotesText(1)).toBe(
			"1 chapter has no current chapter notes and will be left out. Run the Prepass step first to include it.",
		);
		expect(needsNotesText(3)).toStartWith("3 chapters have no current chapter notes");
	});

	test("modelsText reads the report's model list as words", () => {
		expect(modelsText("claude-api · claude-sonnet-5-5")).toBe(
			"Translated with claude-api on claude-sonnet-5-5.",
		);
	});
});

test("no sentence names a CLI command", () => {
	const sentences = [
		GLOSSARY_INTRO,
		NOT_LEARNED_TEXT,
		NO_MATCH_TEXT,
		...Object.values(STATUS_HINTS),
		...Object.values(EMPTY_TAB_TEXT),
		...Object.values(TAB_INTROS),
		staleBundleText("the holdout changed"),
		EVAL_INTRO,
		NO_REPORTS_TEXT,
		SIDE_BY_SIDE_HINT,
		JUDGE_HINT,
		LEARN_FIRST_TEXT,
		needsNotesText(2),
		evalPlanText({ jobs: 0, blocked: 0, estimateUsd: 0 }),
	];
	for (const sentence of sentences) expect(sentence).not.toMatch(/tsuzuki \w|`/);
});

test("a clash with a hidden learned entry names nothing from it (U29)", async () => {
	const { GLOSSARY_REFUSALS } = await import("./words-glossary-edit.ts");
	expect(GLOSSARY_REFUSALS.hiddenClash).toBe(
		"This term clashes with a learned entry that is set aside until Learn runs again, so it cannot be saved now. Run Learn on the pipeline page first.",
	);
});
