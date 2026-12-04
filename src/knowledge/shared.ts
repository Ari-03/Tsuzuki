// Small helpers shared by align, learn and prepass, and the budget guard
// for paid calls made outside the run controller.

import { costUsd, type ModelId } from "../core/pricing.ts";
import type { Store } from "../core/store.ts";
import {
	type AlignmentGroup,
	type Basis,
	type ChapterNotes,
	type ChapterRange,
	type Glossary,
	type ModelChoice,
	type Side,
	type SourceLang,
	ZERO_USAGE,
} from "../core/types.ts";
import type { Engine, EngineProvider, EngineRequest } from "../engines/engine.ts";

/** English names of the source languages, for prompts. */
export const LANGUAGE: Record<SourceLang, string> = {
	zh: "Chinese",
	ko: "Korean",
	ja: "Japanese",
};

/** Length ratio assumed before learn has measured one (matches the workspace default). */
export const DEFAULT_LENGTH_RATIO = 3;

/**
 * The engine for a configured model choice. Throws, with the factory's
 * reason, when that engine is unavailable; steps call this when they are built.
 */
export function engineFor(engines: EngineProvider, choice: ModelChoice): Engine {
	const availability = engines(choice.engine);
	if (availability.kind === "unavailable") {
		throw new Error(
			`Engine ${choice.engine} (for ${choice.model}) is unavailable: ${availability.reason}`,
		);
	}
	return availability.engine;
}

// English (and mixed) text runs about 3.5 characters per token.
const CHARS_PER_TOKEN = 3.5;
const BODY_OVERHEAD_TOKENS = 200;

/**
 * Expected cost of one call, per the rule in ARCHITECTURE section 8: the
 * prefix as cache read, `1.2 × source chars + overhead` (plus any English
 * text in the body) as uncached input, and `1.3 × source chars × lengthRatio
 * / 3.5` as output. Only the order of magnitude matters.
 */
export function estimateUsd(
	model: ModelId,
	parts: { prefixChars: number; sourceChars: number; englishChars?: number; lengthRatio: number },
): number {
	return costUsd(model, {
		...ZERO_USAGE,
		cacheRead: Math.ceil(parts.prefixChars / CHARS_PER_TOKEN),
		inputUncached: Math.ceil(
			1.2 * parts.sourceChars + (parts.englishChars ?? 0) / CHARS_PER_TOKEN + BODY_OVERHEAD_TOKENS,
		),
		output: Math.ceil((1.3 * parts.sourceChars * parts.lengthRatio) / CHARS_PER_TOKEN),
	});
}

/** Thrown by a budget-guarded engine instead of starting a call the budget cannot cover. */
export class BudgetReached extends Error {
	constructor(
		readonly spentUsd: number,
		readonly budgetUsd: number,
	) {
		super(`Budget reached: $${spentUsd.toFixed(4)} of $${budgetUsd.toFixed(2)} spent`);
	}
}

/**
 * Wraps `engines` for paid calls the run controller does not dispatch (align
 * --verify, learn's style and voices calls, the eval judge). A call starts
 * only when the novel's recorded spend plus 1.5 times its estimate (all
 * prompt text as uncached input, a reply a quarter that long) stays within
 * `budgetUsd()`; otherwise it rejects with BudgetReached. Null means no
 * budget. Callers book each answered call in the ledger before the next one.
 */
export function budgetGuard(
	engines: EngineProvider,
	store: Store,
	budgetUsd: () => number | null,
): EngineProvider {
	const estimate = (request: EngineRequest) => {
		const input = Math.ceil((request.prefix.length + request.body.length) / CHARS_PER_TOKEN);
		return costUsd(request.model, {
			...ZERO_USAGE,
			inputUncached: input,
			output: Math.min(request.maxOutputTokens, Math.ceil(input / 4)),
		});
	};
	return (id) => {
		const availability = engines(id);
		if (availability.kind === "unavailable") return availability;
		const { engine } = availability;
		return {
			kind: "ready",
			engine: {
				id: engine.id,
				async complete(request, signal) {
					const budget = budgetUsd();
					const spent = store.totalSpendUsd();
					if (budget !== null && spent + 1.5 * estimate(request) > budget) {
						throw new BudgetReached(spent, budget);
					}
					return engine.complete(request, signal);
				},
			},
		};
	};
}

/** The text of a run of chapters on one side, joined by blank lines. */
export function rangeText(store: Store, side: Side, range: ChapterRange): string {
	const texts: string[] = [];
	for (let index = range.from; index <= range.to; index++) {
		const chapter = store.getChapter(side, index);
		if (chapter) texts.push(chapter.text);
	}
	return texts.join("\n\n");
}

/**
 * A refusal reason that names minors. Such a refusal is final and flags the
 * chapter's notes, so it is never sent again, under any choice or as context.
 */
export const MINORS_REFUSAL = /\b(minors?|child(ren)?|underage|under-age)\b/i;

/** True when a chapter's content check ran, was answered, and found no sexual content with minors. */
export function isClean(notes: ChapterNotes | null): boolean {
	return (
		notes !== null && !notes.contentFlags.minorsInSexualContent && !notes.contentFlags.checkRefused
	);
}

/**
 * True only when every raw chapter in `range` has clean notes (section 10).
 * Missing notes mean not sendable: a raw chapter without clean notes is sent
 * to nothing except the content check itself. A range that names no chapter
 * (reversed, empty or not positive integers) is never sendable, so a malformed
 * range cannot pass by checking nothing.
 */
export function isSendable(store: Store, range: ChapterRange): boolean {
	const { from, to } = range;
	if (!Number.isInteger(from) || !Number.isInteger(to) || from < 1 || from > to) return false;
	for (let index = range.from; index <= range.to; index++) {
		if (!isClean(store.getNotes(index))) return false;
	}
	return true;
}

/** A range with positive integer bounds in order. Read from untyped JSON, so it takes `unknown`. */
export const isRange = (value: unknown): value is ChapterRange => {
	if (typeof value !== "object" || value === null || !("from" in value) || !("to" in value)) {
		return false;
	}
	const { from, to } = value;
	return (
		typeof from === "number" &&
		typeof to === "number" &&
		Number.isInteger(from) &&
		Number.isInteger(to) &&
		from >= 1 &&
		from <= to
	);
};

/**
 * True when `basis` is a list of valid ranges whose raw chapters are all
 * sendable now. Bases are read from files and rows older versions wrote, so
 * anything else (missing, null, malformed) is not cleared.
 */
export function isCleared(store: Store, basis: unknown): basis is Basis {
	return Array.isArray(basis) && basis.every((r) => isRange(r) && isSendable(store, r));
}

/** The union of `bases`, as sorted ranges with overlapping and adjacent ones joined. */
export function joinBasis(...bases: Basis[]): Basis {
	const sorted = bases.flat().toSorted((a, b) => a.from - b.from || a.to - b.to);
	const joined: Basis = [];
	for (const range of sorted) {
		const last = joined.at(-1);
		if (last && range.from <= last.to + 1) last.to = Math.max(last.to, range.to);
		else joined.push({ ...range });
	}
	return joined;
}

/** One raw chapter as a basis. */
export const chapterBasis = (rawIndex: number): Basis => [{ from: rawIndex, to: rawIndex }];

/** A glossary with no entries, used before learn has written one. */
export function emptyGlossary(sourceLang: SourceLang): Glossary {
	return { version: 1, sourceLang, entries: [] };
}

/** "5" or "5–6", for labels and prompts. */
export function rangeLabel(range: ChapterRange): string {
	return range.from === range.to ? `${range.from}` : `${range.from}–${range.to}`;
}

/** An alignment group with both sides. */
export type Paired = AlignmentGroup & { raw: ChapterRange; human: ChapterRange };

/** True when the group has a raw and a human side. */
export function isPaired(group: AlignmentGroup): group is Paired {
	return group.raw !== null && group.human !== null;
}
