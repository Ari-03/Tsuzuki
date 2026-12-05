// The owner-facing sentences of the chapter table and the reader (DESIGN
// sections 9 and 10), next to the shared ones in words.ts. Components show
// these and never build such a sentence themselves. Imports are types only, so
// this file is safe in the browser.

import type { getChapters } from "../api/chapters.ts";
import type { FanWithheld } from "../server/chapters.ts";
import {
	blockedPlanText,
	count,
	type Explanation,
	languageName,
	plural,
	routesText,
	usd,
} from "./words.ts";

/** One row of the chapter table, as the server sends it. */
export type ChapterRow = Awaited<ReturnType<typeof getChapters>>[number];

/**
 * Where a raw chapter stands: fan-translated, translated, flagged, refused,
 * blocked, pending, or stale (translated before the clearance changed, its
 * text set aside until translate runs again).
 */
export type ChapterState = ChapterRow["state"];

/** A chapter-table filter: one state, or every chapter. Pending also holds the stale chapters. */
export type ChapterFilter = ChapterState | "all";

/**
 * The filters of the chapter table, in the order they are shown, with their
 * labels. Stale chapters have none of their own: translate counts them as
 * pending, so the Pending filter shows them (`inFilter`).
 */
export const CHAPTER_FILTERS: { id: ChapterFilter; label: string }[] = [
	{ id: "all", label: "All" },
	{ id: "done", label: "Done" },
	{ id: "flagged", label: "Flagged" },
	{ id: "refused", label: "Refused" },
	{ id: "blocked", label: "Blocked" },
	{ id: "pending", label: "Pending" },
	{ id: "fan", label: "Fan-translated" },
];

/** True when a row in `state` shows under `filter`: its own state's filter, All, or Pending for a stale row. */
export const inFilter = (state: ChapterState, filter: ChapterFilter) =>
	filter === "all" || state === filter || (filter === "pending" && state === "stale");

/** True for a text that names a chapter-table filter. */
export const isChapterFilter = (value: unknown): value is ChapterFilter =>
	CHAPTER_FILTERS.some((filter) => filter.id === value);

/** A chapter's state as one or two words, for the table and the reader's badge. */
export const STATE_LABELS: Record<ChapterState, string> = {
	fan: "fan-translated",
	done: "done",
	flagged: "flagged",
	refused: "refused",
	blocked: "blocked",
	pending: "pending",
	stale: "set aside",
};

/** The table's note for a row: problems, "never sent", missing notes, the eval holdout. */
export function rowNote(row: Pick<ChapterRow, "state" | "problems" | "needsNotes" | "holdout">) {
	const notes: string[] = [];
	if (row.state === "blocked") notes.push("never sent");
	if (row.state === "flagged" && row.problems > 0) notes.push(plural(row.problems, "problem"));
	if (row.needsNotes) notes.push("needs notes");
	if (row.holdout) notes.push("held out for the eval");
	return notes.join(", ");
}

/** Under the heading of the chapter table. */
export function chaptersSummary(rows: Pick<ChapterRow, "state">[]): string {
	if (rows.length === 0) return "No raw chapters yet.";
	const fan = rows.filter((row) => row.state === "fan").length;
	const raw = plural(rows.length, "raw chapter");
	return fan === 0 ? `${raw}.` : `${raw}. The fan translation covers the first ${count(fan)}.`;
}

/** What a filter shows, one line above the rows, or null when the filter needs no words. */
export function filterHint(filter: ChapterFilter): string | null {
	switch (filter) {
		case "flagged":
			return "Translated, but the automatic checks found problems. Open one to read them.";
		case "refused":
			return "A provider declined these. Open one to see who, and whether another provider can try.";
		case "blocked":
			return "These are never sent to any model. The EPUB has a short placeholder for each.";
		case "pending":
			return "Not translated yet, or translated before the clearance changed and set aside until Translate runs again. Chapters that need notes get them when the prepass runs.";
		default:
			return null;
	}
}

/** The table's text when a filter or search leaves no rows. */
export function noRowsText(filter: ChapterFilter, query: string): string {
	if (query !== "") return `No chapter matches “${query}”.`;
	switch (filter) {
		case "all":
			return "This novel has no raw chapters yet. Import the raw novel first.";
		case "fan":
			return "No chapter is covered by the fan translation yet.";
		default:
			return `No chapter is ${STATE_LABELS[filter]} right now.`;
	}
}

/** The reader's heading. */
export const chapterHeading = (index: number) => `Chapter ${count(index)}`;

/** The name of a reader column. */
export function columnName(
	column: "raw" | "machine" | "fan",
	lang: string,
	purpose: "translate" | "eval" = "translate",
) {
	switch (column) {
		case "raw":
			return `Raw (${languageName(lang)})`;
		case "machine":
			return purpose === "eval" ? "Eval translation" : "Machine translation";
		case "fan":
			return "Fan translation";
	}
}

/** Who made a machine translation and what it cost: "claude-sonnet-5-5 on claude-api, $0.036". */
export function madeByText(machine: {
	model: string;
	engine: string;
	costUsd: number;
	costIsEstimate: boolean;
}): string {
	return `${machine.model} on ${machine.engine}, ${usd(machine.costUsd, machine.costIsEstimate)}`;
}

/** A line in place of a column that has nothing to show. */
export function missingText(column: "machine" | "fan", purpose: "translate" | "eval"): string {
	if (column === "fan") return "The fan translation does not cover this chapter.";
	return purpose === "eval" ? "This chapter has no eval translation yet." : "Not translated yet.";
}

/**
 * In place of the fan translation of a pair whose raw chapters are not all
 * checked and clean: one is `blocked`, or one has no content check yet (`unchecked`, H7).
 */
export function fanWithheldText(reason: FanWithheld): string {
	return reason === "blocked"
		? "The fan translation is not shown here: its chapters also cover a raw chapter that is blocked, so they may hold that chapter's text."
		: "The fan translation shows once this chapter is checked. The prepass checks it.";
}

/** The reader's notice for a stale chapter: its translation is set aside, not lost. */
export const staleChapterText: Explanation = {
	title: "Set aside until Translate runs again.",
	body: "This chapter was translated before the clearance changed, so its translation is not shown or put in the EPUB for now. The next translate run keeps it at no cost when what would be sent for it has not changed, and translates it again otherwise.",
};

/** The provider's own words when it declined a chapter. */
export const providerSaidText = (detail: string) => `The provider said: “${detail}”`;

/** Above the switch between the translation and the eval translation of a held-out chapter. */
export const HOLDOUT_TEXT =
	"This chapter is held out for the eval: the fan translation is used to check how well the model does.";

/** The heading over QC findings that did not flag the chapter. */
export const WARNINGS_HEADING = "The checks also noticed";

/** Why the redo and send buttons are off while something else holds the novel. */
export const BUSY_TEXT = "Something is running for this novel. Wait for it to finish, or stop it.";

/** The label of the button that sends one flagged chapter again. */
export const REDO_ONE_LABEL = "Redo this chapter…";

/** The label of the button that sends every flagged chapter again. */
export const REDO_FLAGGED_LABEL = "Redo flagged chapters…";

/** What the start dialogs say before anything is sent. */
export type StartWords = { title: string; intro: string; start: string };

/** The dialog for sending one flagged chapter again. */
export function redoOneWords(index: number): StartWords {
	return {
		title: `Redo chapter ${count(index)}`,
		intro: `Tsuzuki sends chapter ${count(index)} again, with the problems the checks found, so the model can fix them. The new translation replaces the old one.`,
		start: "Redo the chapter",
	};
}

/**
 * The dialog for sending every flagged chapter again. Only flagged chapters
 * go; chapters not translated yet are left for an ordinary translate run.
 */
export function redoFlaggedWords(flagged: number): StartWords {
	const these = flagged === 1 ? "the flagged chapter" : `the ${count(flagged)} flagged chapters`;
	return {
		title: "Redo the flagged chapters",
		intro: `Tsuzuki sends ${these} again, with the problems the checks found, so the model can fix them. Each new translation replaces the old one. Chapters not translated yet are left alone.`,
		start: flagged === 1 ? "Redo 1 chapter" : `Redo ${count(flagged)} chapters`,
	};
}

/** The dialog for sending a declined chapter once to another provider. */
export function sendToWords(index: number, engine: string): StartWords {
	return {
		title: `Send chapter ${count(index)} to ${engine}`,
		intro: `Tsuzuki sends chapter ${count(index)} once to ${engine}. If it declines too, the chapter stays untranslated.`,
		start: `Send to ${engine}`,
	};
}

/**
 * The plan line of a start dialog: how many chapters are sent, the estimate
 * and the models they go to (`routesText`), and how many are recorded as
 * blocked at no cost. When no engine can be used, the plan's `noEngine`
 * sentence in their place (U69).
 */
export function planText(plan: {
	jobs: number;
	blocked: number;
	estimateUsd: number;
	routes: Parameters<typeof routesText>[0];
	noEngine?: string | null;
}): string {
	if (plan.jobs > 0 && plan.noEngine) return plan.noEngine;
	const blocked = blockedPlanText(plan.blocked);
	if (plan.jobs === 0 && plan.blocked === 0) {
		return "There is nothing to send: this may have changed since the page loaded. Close this and look again.";
	}
	if (plan.jobs === 0) return `Nothing is sent. ${blocked}`;
	const sent = `Sends ${plural(plan.jobs, "chapter")}, estimated ${usd(plan.estimateUsd, false)}, ${routesText(plan.routes)}.`;
	return blocked === "" ? sent : `${sent} ${blocked}`;
}

/** In place of the plan line while the server works it out. */
export const PLANNING_TEXT = "Working out what this would send…";

/** Under the plan line: the estimate is rough. */
export const ESTIMATE_NOTE = "The estimate is rough. The real cost shows in the run panel.";

/** The budget line of a start dialog. */
export function budgetLine(spend: {
	totalUsd: number;
	hasEstimate: boolean;
	budgetUsd: number | null;
}): string {
	const spent = usd(spend.totalUsd, spend.hasEstimate);
	return spend.budgetUsd === null
		? `No budget: this run can spend without a cap. ${spent} spent so far.`
		: `Budget ${usd(spend.budgetUsd, false)} for this novel in total. ${spent} spent so far.`;
}
