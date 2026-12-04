// Small helpers shared by align, learn and prepass.

import { costUsd, type ModelId } from "../core/pricing.ts";
import type { Store } from "../core/store.ts";
import {
	type AlignmentGroup,
	type ChapterRange,
	type Glossary,
	type ModelChoice,
	type Side,
	type SourceLang,
	ZERO_USAGE,
} from "../core/types.ts";
import type { Engine, EngineProvider } from "../engines/engine.ts";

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

/** The text of a run of chapters on one side, joined by blank lines. */
export function rangeText(store: Store, side: Side, range: ChapterRange): string {
	const texts: string[] = [];
	for (let index = range.from; index <= range.to; index++) {
		const chapter = store.getChapter(side, index);
		if (chapter) texts.push(chapter.text);
	}
	return texts.join("\n\n");
}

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
