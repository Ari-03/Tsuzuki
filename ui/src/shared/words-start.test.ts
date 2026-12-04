// The start dialogs' newer sentences: the judge's share of an eval plan, the
// learn dialog's holdout field, and the clearance card's link to an earlier page.

import { describe, expect, test } from "bun:test";
import { fanWithheldText, staleChapterText } from "./words-chapters.ts";
import { evalPlanText, JUDGE_HINT, judgePlanText } from "./words-eval.ts";
import { epubInvalidText } from "./words-export.ts";
import { GLOSSARY_REFUSALS } from "./words-glossary-edit.ts";
import {
	clearancePageFirst,
	defaultHoldout,
	HOLDOUT_LABEL,
	holdoutHint,
	holdoutProblem,
	planChangedText,
	planText,
	restampLines,
	setAsideText,
} from "./words-pipeline.ts";

describe("a judged eval", () => {
	test("never says nothing is sent while the judge has groups to score", () => {
		const judge = { calls: 2, estimateUsd: 0.04, groups: { eligible: 3, scored: 1 } };
		expect(evalPlanText({ jobs: 0, blocked: 0, estimateUsd: 0, judge })).not.toContain(
			"nothing is sent",
		);
		expect(evalPlanText({ jobs: 0, blocked: 0, estimateUsd: 0, judge })).toContain(
			"none is translated again",
		);
		expect(planText({ jobs: 0, blocked: 0, estimateUsd: 0, judge })).toBe(
			"No chapter to translate: every one is already done.",
		);
		expect(judgePlanText(judge)).toBe(
			"Scoring sends 2 requests to the second model, estimated $0.040 more.",
		);
	});

	test("says so when the judge has scored everything already", () => {
		const judge = { calls: 0, estimateUsd: 0, groups: { eligible: 3, scored: 3 } };
		expect(evalPlanText({ jobs: 0, blocked: 0, estimateUsd: 0, judge })).toContain(
			"nothing is sent",
		);
		expect(planText({ jobs: 0, blocked: 0, estimateUsd: 0, judge })).toMatch(/^Nothing to send/);
		expect(judgePlanText(judge)).toBe(
			"The second model has already scored these chapters, so it is not asked again.",
		);
		expect(JUDGE_HINT).not.toContain("not in the estimate");
	});
});

describe("the learn dialog's holdout", () => {
	test("starts low enough to leave a pair to learn from", () => {
		expect(defaultHoldout(8, 100)).toBe(8);
		expect(defaultHoldout(8, 5)).toBe(4);
		expect(defaultHoldout(8, 1)).toBe(0);
		expect(defaultHoldout(8, 0)).toBe(0);
	});

	test("is checked against the number of pairs, in plain words", () => {
		expect(HOLDOUT_LABEL).toBe("Chapters kept back to test quality");
		expect(holdoutProblem(4, 5)).toBeNull();
		expect(holdoutProblem(0, 5)).toBeNull();
		expect(holdoutProblem(5, 5)).toBe(
			"Enter a whole number from 0 to 4, so at least one pair of chapters is left to learn from.",
		);
		expect(holdoutProblem(null, 5)).not.toBeNull();
		expect(holdoutProblem(-1, 5)).not.toBeNull();
		expect(holdoutProblem(1, 1)).toBe(
			"Enter 0: the only pair of chapters is needed to learn from.",
		);
		expect(holdoutHint(5)).toContain("from 0 to 4: at least one of the 5 pairs");
		expect(holdoutHint(1)).toContain("none can be kept back");
	});
});

test("the clearance card's link to the Alignment page says why", () => {
	const align = clearancePageFirst("align");
	expect(align.label).toBe("Pair the chapters again");
	expect(align.about).toContain("Alignment page");
});

test("no new sentence names a CLI command", () => {
	const sentences = [
		evalPlanText({ jobs: 0, blocked: 0, estimateUsd: 0, judge: { calls: 1 } }),
		judgePlanText({ calls: 1, estimateUsd: 0.01, groups: { eligible: 1, scored: 0 } }),
		judgePlanText({ calls: 0, estimateUsd: 0, groups: { eligible: 0, scored: 0 } }),
		JUDGE_HINT,
		holdoutHint(3),
		holdoutHint(1),
		holdoutProblem(9, 3) ?? "",
		clearancePageFirst("align").about,
		clearancePageFirst("import").about,
		planChangedText,
		...restampLines({ restamped: 2, retranslated: 1 }),
		setAsideText(2) ?? "",
		staleChapterText.title,
		staleChapterText.body,
		fanWithheldText("blocked"),
		fanWithheldText("unchecked"),
		epubInvalidText,
		GLOSSARY_REFUSALS.hiddenClash,
	];
	for (const sentence of sentences) expect(sentence).not.toMatch(/tsuzuki \w|`/);
});
