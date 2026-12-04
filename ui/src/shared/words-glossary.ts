// The glossary page's sentences and names (DESIGN section 9, "Glossary"): what
// a glossary entry's kind, status and origin mean, and what each tab says when
// it is empty or out of date. Types only from src/core, so it is safe in the browser.

import type { GlossaryEntry, TermType } from "../../../src/core/types.ts";
import { plural, staleText } from "./words.ts";

/** The four tabs of the glossary page, in order. */
export const GLOSSARY_TABS = ["glossary", "style", "voices", "examples"] as const;

/** One tab of the glossary page. */
export type GlossaryTab = (typeof GLOSSARY_TABS)[number];

/** Each tab's label. */
export const TAB_NAMES: Record<GlossaryTab, string> = {
	glossary: "Glossary",
	style: "Style guide",
	voices: "Voices",
	examples: "Examples",
};

/** What kind of thing a term names. */
export const KIND_NAMES: Record<TermType, string> = {
	character: "Character",
	place: "Place",
	organization: "Organization",
	skill: "Skill",
	item: "Item",
	title: "Title",
	other: "Other",
};

/** How firmly a term is held: the word in the table. */
export const STATUS_NAMES: Record<GlossaryEntry["status"], string> = {
	locked: "Locked",
	provisional: "Provisional",
};

/** What each status means, for the filter's tooltip and the page's opening. */
export const STATUS_HINTS: Record<GlossaryEntry["status"], string> = {
	locked: "Taken from the fan translation. The checks flag a chapter that renders it differently.",
	provisional: "Found in chapters the fan translation never reached. The checks only point it out.",
};

/** Where an entry came from. */
export const ORIGIN_NAMES: Record<GlossaryEntry["origin"], string> = {
	human: "Fan translation",
	prepass: "Chapter notes",
	manual: "Set by you",
};

/** The glossary page's opening line. */
export const GLOSSARY_INTRO =
	"The names and terms Tsuzuki keeps the same in every chapter, and the style it learned from the fan translation.";

/** The whole page before the first learn. */
export const NOT_LEARNED_TEXT =
	"Nothing is learned yet. The Learn step on the pipeline page builds the glossary, the style guide, the voices and the examples from the paired chapters.";

/** The banner over a bundle that is out of date, for the store's reason. */
export function staleBundleText(reason: string): string {
	return `${staleText(reason).cause} Until Learn runs again, only the terms you set are shown here, and new chapters are not translated with the rest.`;
}

/** The search box's placeholder. */
export const SEARCH_PLACEHOLDER = "A name, in either language";

/** Under the glossary table when nothing matches the search and filters. */
export const NO_MATCH_TEXT = "No entry matches. Try fewer letters, or clear the filters.";

/** "Showing 12 of 1,204 entries", or "1,204 entries" when nothing is filtered out. */
export function shownText(shown: number, total: number): string {
	const entries = plural(total, "entry", "entries");
	return shown === total ? entries : `Showing ${shown.toLocaleString("en-US")} of ${entries}`;
}

/** How many chapters a term was seen in: "402 chapters". */
export const seenText = (chapters: number) => plural(chapters, "chapter");

/** The other source forms that take the same rendering. */
export const aliasText = (aliases: string[]) => `Also written ${aliases.join(", ")}`;

/** An empty tab, by tab. */
export const EMPTY_TAB_TEXT: Record<Exclude<GlossaryTab, "glossary">, string> = {
	style: "The style guide is empty.",
	voices:
		"No voices were learned. They describe how characters who speak often in the fan translation sound.",
	examples: "No example passages were learned.",
};

/** The opening line of each tab other than the glossary. */
export const TAB_INTROS: Record<Exclude<GlossaryTab, "glossary">, string> = {
	style: "How the fan translation reads, written down so every new chapter follows it.",
	voices: "How the main characters speak, so their lines sound the same in every chapter.",
	examples:
		"Short passages with the fan translator's version. The model sees them as samples of the style to follow.",
};

/** The label of an example passage: which raw chapter it is from. */
export const exampleLabel = (rawIndex: number) => `From raw chapter ${rawIndex}`;
