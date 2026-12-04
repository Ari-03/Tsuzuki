// What may be sent to a provider right now (ARCHITECTURE section 10). Every
// derived artifact records its `Basis`, the raw chapters it was built from;
// these functions keep or rebuild each one from what is sendable at the moment
// of the call, so data from a chapter flagged later never leaves the machine.

import type { Store } from "../core/store.ts";
import type { Basis, ChapterNotes, Glossary, GlossaryEntry, Learned } from "../core/types.ts";
import { mergeTerms, type TermObservation } from "./glossary.ts";
import { chapterBasis, isClean, isCleared, joinBasis } from "./shared.ts";

/** An entry's basis as it counts for sending: none for a `manual` entry, which the owner wrote. */
export const basisOf = (entry: GlossaryEntry): Basis =>
	entry.origin === "manual" ? [] : entry.basis;

/** Notes whose summary and terms may be sent: their whole basis, the chapter included, is cleared. */
export type ClearedNotes = ChapterNotes & { basis: Basis };

/**
 * True when the summary and terms of `notes` may be sent now: the chapter is
 * clean and the notes' basis is cleared.
 */
export const notesCleared = (store: Store, notes: ChapterNotes): notes is ClearedNotes =>
	isClean(notes) && isCleared(store, notes.basis);

// The first holdout raw chapter, or 1 when no split is saved.
export function holdoutFromOf(store: Store): number {
	const parsed = Number.parseInt(store.getMeta("holdout_raw_from") ?? "", 10);
	return Number.isNaN(parsed) ? 1 : parsed;
}

/**
 * What the prepass merges: the terms of cleared notes (`notesCleared`) at or
 * after the holdout start, each with the chapter and the notes' basis.
 */
export function prepassObservations(store: Store): TermObservation[] {
	const holdoutFrom = holdoutFromOf(store);
	return store
		.listNotes()
		.filter((notes) => notes.rawIndex >= holdoutFrom)
		.filter((notes) => notesCleared(store, notes))
		.flatMap((notes) =>
			notes.terms.map((term) => ({
				term,
				rawIndex: notes.rawIndex,
				basis: joinBasis(chapterBasis(notes.rawIndex), notes.basis),
			})),
		);
}

// Provisional prepass entries are rebuilt from the notes on every use, never trusted as saved.
const isRebuilt = (entry: GlossaryEntry) =>
	entry.origin === "prepass" && entry.status === "provisional";

/**
 * `glossary` as it may be sent now. Manual entries stay. Every other entry
 * stays only while its basis is cleared, except provisional prepass entries,
 * which are rebuilt as a prepass merged now would make them (from the cleared
 * notes `prepassObservations` gives) and dropped when none names them. The
 * rebuild routes observations only through entries that stay, and adds no
 * entry. So a term, alias or rendering known from a chapter flagged since is
 * never sent, even before the next learn or prepass.
 */
export function sendableGlossary(store: Store, glossary: Glossary): Glossary {
	const standing = glossary.entries.filter(
		(entry) => isRebuilt(entry) || isCleared(store, basisOf(entry)),
	);
	const known = new Set(standing.map((entry) => entry.source));
	const merged = mergeTerms(
		prepassObservations(store),
		{ ...glossary, entries: standing },
		"prepass",
	);
	return {
		...glossary,
		entries: merged.entries.filter(
			(entry) => known.has(entry.source) && isCleared(store, basisOf(entry)),
		),
	};
}

/**
 * What of `learned` may be sent now: the glossary as `sendableGlossary` gives
 * it, the style guide only while its basis is cleared (else empty), the
 * voices whose basis is cleared, and the examples with an integer `rawIndex`
 * inside a valid `raw` range (their aligned group) that is sendable. Older
 * learned files lack these records; what has none is never sent.
 */
export function sendableLearned(store: Store, learned: Learned): Learned {
	return {
		...learned,
		glossary: sendableGlossary(store, learned.glossary),
		styleGuide: isCleared(store, learned.styleBasis) ? learned.styleGuide : "",
		examples: learned.examples.filter(
			(e) =>
				Number.isInteger(e.rawIndex) &&
				isCleared(store, [e.raw]) &&
				e.raw.from <= e.rawIndex &&
				e.rawIndex <= e.raw.to,
		),
		voices: learned.voices.filter((v) => isCleared(store, v.basis)),
	};
}
