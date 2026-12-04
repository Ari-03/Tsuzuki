// Small helpers shared by align, learn and prepass, and what a request is
// expected to cost.

import { costUsd, type ModelId } from "../core/pricing.ts";
import type { Store } from "../core/store.ts";
import {
	type AlignmentGroup,
	type ChapterRange,
	type Glossary,
	isClean,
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

/**
 * What one request is expected to cost: all its prompt text as uncached
 * input and a reply a quarter that long, at most `maxOutputTokens`. The run
 * controller reserves 1.5 times this for a finishing call before it starts.
 */
export function requestCostUsd(request: EngineRequest): number {
	return promptCostUsd(
		request.model,
		request.prefix.length + request.body.length,
		request.maxOutputTokens,
	);
}

/** `requestCostUsd` for a prompt of `promptChars` characters on `model`, before it is built. */
export function promptCostUsd(model: ModelId, promptChars: number, maxOutputTokens: number) {
	const input = Math.ceil(promptChars / CHARS_PER_TOKEN);
	return costUsd(model, {
		...ZERO_USAGE,
		inputUncached: input,
		output: Math.min(maxOutputTokens, Math.ceil(input / 4)),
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

export { MINORS_REFUSAL } from "../engines/gate.ts";
export { isClean };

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
