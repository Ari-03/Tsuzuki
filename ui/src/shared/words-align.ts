// The alignment page's sentences (DESIGN section 9, "Alignment"), as plain
// functions of the data, so the page builds none itself. Types only from the
// server side, so this file is safe in the browser.

import type { AlignmentGroup, ChapterRange } from "../../../src/core/types.ts";
import { count, plural, usd } from "./words.ts";

/** How a pair was made, as the table says it. */
export const METHOD_LABELS: Record<AlignmentGroup["method"], string> = {
	auto: "automatic",
	verified: "checked",
	manual: "set by hand",
};

/** Which pairs the table shows. Low-confidence is the default. */
export const ALIGN_FILTERS = ["weak", "unpaired", "all"] as const;

/** One of `ALIGN_FILTERS`. */
export type AlignFilter = (typeof ALIGN_FILTERS)[number];

/** The filter buttons' words. */
export const FILTER_LABELS: Record<AlignFilter, string> = {
	weak: "Low confidence",
	unpaired: "Without a match",
	all: "All",
};

/** A chapter range as the table shows it: "112", "118–119", or a dash for no chapters. */
export function rangeText(range: ChapterRange | null): string {
	if (range === null) return "–";
	return range.from === range.to ? count(range.from) : `${count(range.from)}–${count(range.to)}`;
}

/** A confidence as a percentage: "41%". */
export const confidenceText = (confidence: number) => `${Math.round(confidence * 100)}%`;

/** The line under the page heading. */
export function alignSummaryText(view: { pairs: number; firstUntranslated: number }): string {
	return `${plural(view.pairs, "pair")}. Translation starts at raw chapter ${count(view.firstUntranslated)}.`;
}

/** What the table says when the chosen filter has no rows. */
export function emptyFilterText(filter: AlignFilter): string {
	switch (filter) {
		case "weak":
			return "No low-confidence pairs. Every pair looks right.";
		case "unpaired":
			return "Every chapter has a match.";
		case "all":
			return "Nothing is paired yet.";
	}
}

/** Why there is no pairing yet, and what to do. */
export function noAlignmentText(chapters: { raw: number; human: number }): string {
	if (chapters.raw === 0 || chapters.human === 0) {
		return "Import both the raw novel and the fan translation first.";
	}
	return "The chapters are not paired yet. Pairing is free and takes a moment.";
}

/** The four numbers of the fix form, as typed. */
export type FixFields = { rawFrom: string; rawTo: string; humanFrom: string; humanTo: string };

// One side's two fields as a range of that side's chapters, or the sentence that says what is wrong.
function parseRange(
	from: string,
	to: string,
	chapters: number,
	name: string,
): ChapterRange | string {
	const a = Number(from.trim());
	const b = to.trim() === "" ? a : Number(to.trim());
	if (from.trim() === "" || !Number.isInteger(a) || !Number.isInteger(b)) {
		return `Enter whole chapter numbers for the ${name}.`;
	}
	if (a < 1 || b > chapters) {
		return `The ${name} has chapters 1 to ${count(chapters)}.`;
	}
	if (b < a) return `The ${name} range has to start before it ends.`;
	return { from: a, to: b };
}

/**
 * Reads the fix form into a pair, or a sentence that says what is wrong. An
 * empty "to" field means the same chapter as "from".
 */
export function parseFix(
	fields: FixFields,
	chapters: { raw: number; human: number },
): { raw: ChapterRange; human: ChapterRange } | { error: string } {
	const raw = parseRange(fields.rawFrom, fields.rawTo, chapters.raw, "raw novel");
	if (typeof raw === "string") return { error: raw };
	const human = parseRange(fields.humanFrom, fields.humanTo, chapters.human, "fan translation");
	if (typeof human === "string") return { error: human };
	return { raw, human };
}

const chapterWord = (range: ChapterRange) => (range.from === range.to ? "chapter" : "chapters");

/** What the page says after a fix is saved. */
export function fixSavedText(fix: { raw: ChapterRange; human: ChapterRange }): string {
	return `Saved. Raw ${chapterWord(fix.raw)} ${rangeText(fix.raw)} ${fix.raw.from === fix.raw.to ? "is" : "are"} now paired with fan-translated ${chapterWord(fix.human)} ${rangeText(fix.human)}, set by hand. A fix by hand is kept when the chapters are paired again.`;
}

/** Under the fix form: what saving does. */
export const FIX_NOTE =
	"Pairs that overlap this one are replaced. If the pairing changes, what Tsuzuki learned has to be rebuilt; the Pipeline page will say so.";

/** The paid check's confirmation: what it does, with which model, and the money. */
export function verifyConfirmText(state: {
	weak: number;
	model: string;
	spend: { totalUsd: number; hasEstimate: boolean; budgetUsd: number | null };
}): { what: string; money: string } {
	const pairs =
		state.weak === 0
			? "the last pair"
			: `the ${plural(state.weak, "low-confidence pair")} (at most 30) and the last pair`;
	const spent = usd(state.spend.totalUsd, state.spend.hasEstimate);
	return {
		what: `The cheap model (${state.model}) reads ${pairs} and says whether the chapters really match. Pairs it confirms are marked as checked. Raw chapters without notes get their content check first. This costs a little money.`,
		money:
			state.spend.budgetUsd === null
				? `No budget: this check can spend without a cap. Spent so far: ${spent}.`
				: `Spent so far: ${spent} of the ${usd(state.spend.budgetUsd, false)} budget. The check stops when the budget is reached.`,
	};
}

/** How the paid check went, as returned by the server. */
export type VerifyResult =
	| { stoppedBy: "stop" }
	| { stoppedBy: "budget" | "clearance" | null; unverified: number; skipped: number };

/** What the page says after the paid check, given how many pairs it newly marked as checked. */
export function verifyResultText(result: VerifyResult, checked: number): string {
	if (result.stoppedBy === "stop") {
		return "Stopped. The pairing is saved, and pairs checked before the stop keep their mark.";
	}
	const marked =
		checked === 0
			? "No pair was newly marked as checked."
			: `${plural(checked, "pair")} ${checked === 1 ? "is" : "are"} now marked as checked.`;
	const parts = [marked];
	if (result.stoppedBy === "budget") {
		parts.push(
			`The budget was reached, so ${plural(result.unverified, "pair")} ${result.unverified === 1 ? "was" : "were"} not checked. Raise the budget in Settings to check the rest.`,
		);
	} else if (result.stoppedBy === "clearance") {
		parts.push(
			"The content check flagged a chapter, so checking stopped. That chapter will never be sent. The Pipeline page shows what to do next.",
		);
	}
	if (result.skipped > 0) {
		parts.push(
			`${plural(result.skipped, "pair")} ${result.skipped === 1 ? "was" : "were"} not checked because ${result.skipped === 1 ? "its raw chapter is" : "their raw chapters are"} blocked and never sent.`,
		);
	}
	return parts.join(" ");
}

/** The reset confirmation. */
export const RESET_CONFIRM =
	"Every chapter is paired again automatically. Your fixes by hand and the checked marks are dropped. If the pairing changes, what Tsuzuki learned has to be rebuilt; the Pipeline page will say so.";

/** Why the page's buttons cannot be pressed right now, or null when they can. */
export function alignBlockedText(state: { busy: boolean; busyElsewhere: boolean }): string | null {
	if (state.busyElsewhere) return "Changes have to wait until the other command is done.";
	if (state.busy) return "Changes have to wait until the work above is done.";
	return null;
}

/** Why the paid check cannot start: the cheap model's provider is not set up. */
export function verifyUnavailableText(engine: string, reason: string | null): string {
	return `The cheap model runs on ${engine}, which is not available${reason ? `: ${reason}` : ""}. The Settings page says how to set it up.`;
}
