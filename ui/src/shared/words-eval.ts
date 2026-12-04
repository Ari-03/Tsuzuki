// The eval page's sentences (DESIGN section 9, "Eval"): what an eval is, the
// report list, the facts above a report and the start dialog. Plain functions
// of the data; nothing here names a CLI command.

import type { EvalFacts } from "../../../src/app/index.ts";
import { blockedPlanText, count, plural, staleText, usd } from "./words.ts";

/** The eval page's opening line. */
export const EVAL_INTRO =
	"An eval translates the held-out chapters, which the fan translation already covers, without showing the model the fan version. Comparing the two shows how good the translation is and what a chapter costs, before the rest of the book is paid for.";

/** The page before the first report. */
export const NO_REPORTS_TEXT =
	"No eval yet. It translates only a few chapters, so it costs little, and it tells you what the rest of the book will cost.";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/**
 * "4 Dec 2026, 09:41" in local time, built by hand so the server's and the
 * browser's rendering agree. Null for a time that does not parse.
 */
export function dateText(iso: string): string | null {
	const at = new Date(iso);
	if (Number.isNaN(at.getTime())) return null;
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${at.getDate()} ${MONTHS[at.getMonth()]} ${at.getFullYear()}, ${pad(at.getHours())}:${pad(at.getMinutes())}`;
}

/** A report's name in the list. */
export const reportName = (runId: number) => `Run ${runId}`;

/** The line under a report's name: when it ran, and its outcome when it did not finish. */
export function reportWhen(report: { startedAt: string; outcome: string | null }): string {
	const when = dateText(report.startedAt) ?? "";
	if (report.outcome === null || report.outcome === "finished") return when;
	return `${when} (${report.outcome})`;
}

/**
 * The facts strip above a report: label and value, in reading order. The
 * amounts carry `~` when part of the measured cost was priced by estimate.
 */
export function factRows(facts: EvalFacts): { label: string; value: string; note: string }[] {
	const money = (value: number | null) => (value === null ? "–" : usd(value, facts.hasEstimate));
	return [
		{
			label: "Per chapter",
			value: money(facts.perChapterUsd),
			note: `measured on ${plural(facts.chapters, "chapter")}`,
		},
		{
			label: "The rest of the book",
			value: money(facts.projectedUsd),
			note: `projected for ${plural(facts.leftChapters, "chapter")}`,
		},
		{
			label: "Per 1,000 source characters",
			value: money(facts.per1kUsd),
			note: `${money(facts.measuredUsd)} in total`,
		},
		{
			label: "From cache",
			value: facts.cacheShare === null ? "–" : `${Math.round(facts.cacheShare * 100)}%`,
			note: "of the prompt",
		},
	];
}

/** When a report's run started, as a sentence. */
export const ranText = (when: string) => `Ran ${when}.`;

/** Which models a report used, for the line under its heading. */
export const modelsText = (models: string) =>
	`Translated with ${models.replaceAll(" · ", " on ")}.`;

/** Over a report written before the clearance changed: only its numbers are shown. */
export const staleReportText = (reason: string) =>
	`${staleText(reason).cause} This report was written before that, so only its numbers are shown. Run the eval again to read its chapters and findings.`;

/** The heading over the links into the reader. */
export const SIDE_BY_SIDE_TITLE = "Read side by side";

/** Under that heading. */
export const SIDE_BY_SIDE_HINT =
	"Each held-out chapter opens in the reader with the eval translation next to the fan translation.";

/** One link into the reader. */
export const chapterLink = (rawIndex: number) => `Chapter ${count(rawIndex)}`;

/** The button that opens the start dialog. */
export const RUN_EVAL_LABEL = "Run eval…";

/** The start dialog's button. */
export const START_EVAL_LABEL = "Start the eval";

/**
 * What the eval will translate and cost, from the plan, and the held-out
 * chapters it records as blocked at no cost. With the judge, its calls are a
 * separate line (`judgePlanText`), so "nothing is sent" is said only when the
 * judge has nothing to score either.
 */
export function evalPlanText(plan: {
	jobs: number;
	blocked: number;
	estimateUsd: number;
	judge?: { calls: number } | null;
}): string {
	if (plan.blocked > 0) {
		const sent =
			plan.jobs === 0
				? "No held-out chapter is sent."
				: `This sends ${plural(plan.jobs, "held-out chapter")}, estimated ${usd(plan.estimateUsd, false)}.`;
		return `${sent} ${blockedPlanText(plan.blocked)}`;
	}
	if (plan.jobs === 0 && (plan.judge?.calls ?? 0) > 0) {
		return "Every held-out chapter already has an eval translation with these settings, so none is translated again.";
	}
	if (plan.jobs === 0) {
		return "Every held-out chapter already has an eval translation with these settings, so nothing is sent. The report is written again from them.";
	}
	return `This sends ${plural(plan.jobs, "held-out chapter")}. Estimated cost: ${usd(plan.estimateUsd, false)}, a rough guess until the first chapters finish.`;
}

/** Spend so far against the budget, for the start dialog; `~` when part of it is an estimate. */
export function budgetLine(spend: {
	totalUsd: number;
	hasEstimate: boolean;
	budgetUsd: number | null;
}): string {
	return spend.budgetUsd === null
		? "No budget: this run can spend without a cap."
		: `Budget: ${usd(spend.budgetUsd, false)} for this novel in total, ${usd(spend.totalUsd, spend.hasEstimate)} spent so far.`;
}

/** The warning when held-out chapters lack current notes. */
export function needsNotesText(chapters: number): string {
	return `${plural(chapters, "chapter")} ${chapters === 1 ? "has" : "have"} no current chapter notes and will be left out. Run the Prepass step first to include ${chapters === 1 ? "it" : "them"}.`;
}

/**
 * What scoring with the second model adds to an eval, apart from the
 * chapters. With no call to make, `groups` tells "nothing can be scored yet"
 * (no group has an eval translation of every chapter) from "already scored".
 */
export function judgePlanText(judge: {
	calls: number;
	estimateUsd: number;
	groups: { eligible: number; scored: number };
}): string {
	if (judge.calls === 0 && judge.groups.eligible === 0) {
		return "No held-out chapter can be scored yet: each needs its eval translation first, so the second model is not asked.";
	}
	if (judge.calls === 0) {
		return "The second model has already scored these chapters, so it is not asked again.";
	}
	return `Scoring sends ${plural(judge.calls, "request")} to the second model, estimated ${usd(judge.estimateUsd, false)} more.`;
}

/** The judge checkbox and its hint. */
export const JUDGE_LABEL = "Also have a second model score each chapter";

/** Under the judge checkbox. */
export const JUDGE_HINT =
	"It reads the source, the fan translation and the eval translation and scores accuracy, fluency and style. This costs extra; when it is ticked, the estimate above shows how much.";

/** Why the eval cannot start: nothing learned yet. */
export const LEARN_FIRST_TEXT =
	"Learn first: the eval translates with what was learned from the paired chapters.";

/** Why the eval cannot start: something already runs in this novel. */
export const BUSY_TEXT =
	"Something is already running for this novel. Start the eval when it is done.";

/** While the plan loads. */
export const PLANNING_TEXT = "Counting the chapters…";
