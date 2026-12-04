// The prepass: summary, terms and content flags for each raw chapter, written
// from the raw text by the cheap model (ARCHITECTURE section 4). Its `finish`
// fixes the glossary that translation then uses.

import type { Job, Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { ChapterRange, Glossary } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import type { EngineProvider } from "../engines/engine.ts";
import { mergeTerms } from "./glossary.ts";
import { isNotesReply, NOTES_SCHEMA } from "./schemas.ts";
import { DEFAULT_LENGTH_RATIO, emptyGlossary, engineFor, estimateUsd, LANGUAGE } from "./shared.ts";

/**
 * Builds the prepass step over `range`, or by default from
 * `meta.holdout_raw_from - context.summaries` (at least 1) to the last raw
 * chapter. One job per chapter without notes. The glossary is the cached
 * prefix, so the first job primes it. `finish` merges the terms of all
 * stored notes into the glossary as provisional prepass entries.
 * Throws when the cheap engine is unavailable.
 */
export function prepassStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	range: ChapterRange | null,
): Step<Job> {
	const { store, config } = workspace;
	const engine = engineFor(engines, config.cheap);
	const lang = config.book.sourceLang;
	const holdoutFrom = Number.parseInt(store.getMeta("holdout_raw_from") ?? "", 10);
	const span = range ?? {
		from: Math.max(1, (Number.isNaN(holdoutFrom) ? 1 : holdoutFrom) - config.context.summaries),
		to: store.chapterCount("raw"),
	};
	const learned = workspace.loadLearned();
	const prefix = prepassPrefix(LANGUAGE[lang], learned?.glossary ?? emptyGlossary(lang));
	const lengthRatio = learned?.lengthRatio ?? DEFAULT_LENGTH_RATIO;

	const noted = new Set(store.listNotes(span).map((n) => n.rawIndex));
	const pending = new Map(
		store
			.listChapters("raw", span)
			.filter((c) => !noted.has(c.index))
			.map((c) => [`raw:${c.index}`, c]),
	);
	const jobs: Job[] = [...pending].map(([id, c]) => ({
		id,
		label: `${c.index} ${c.title}`,
		estimateUsd: estimateUsd(config.cheap.model, {
			prefixChars: prefix.length,
			sourceChars: c.charCount,
			lengthRatio,
		}),
	}));

	return {
		jobs,
		primeFirst: true,
		worker: async (job, signal) => {
			const info = pending.get(job.id);
			const chapter = info ? store.getChapter("raw", info.index) : null;
			if (!chapter) throw new Error(`Unknown prepass job ${job.id}`);
			const result = await engine.complete(
				requestFor(config.cheap, {
					purpose: "prepass",
					prefix,
					body: `Chapter ${chapter.index}: ${chapter.title}\n\n${chapter.text}`,
					json: NOTES_SCHEMA,
					maxOutputTokens: config.maxOutputTokens,
					cacheTtl: config.cacheTtl,
				}),
				signal,
			);
			store.addLedger([
				ledgerEntry(result, { runId, purpose: "prepass", rawIndex: chapter.index }),
			]);
			const notes = parseJsonReply(result, isNotesReply);
			store.saveNotes({
				rawIndex: chapter.index,
				summary: notes.summary.trim(),
				terms: notes.terms,
				contentFlags: notes.contentFlags,
				model: result.model,
			});
			return { costUsd: result.costUsd, mark: "done" };
		},
		finish: async () => {
			const observations = store
				.listNotes()
				.flatMap((notes) => notes.terms.map((term) => ({ term, rawIndex: notes.rawIndex })));
			const current = workspace.loadLearned()?.glossary ?? emptyGlossary(lang);
			workspace.saveLearned({ glossary: mergeTerms(observations, current, "prepass") });
		},
	};
}

// Instructions, then the glossary sorted by source, one entry per line. Byte-stable for a given glossary.
function prepassPrefix(language: string, glossary: Glossary): string {
	const entries = [...glossary.entries]
		.sort((a, b) => (a.source < b.source ? -1 : a.source > b.source ? 1 : 0))
		.map((e) => `${e.source} → ${e.rendering} (${e.type}, ${e.gender})`);
	return [
		`You read one chapter of a ${language} web novel and write notes for its English translator.`,
		"`summary`: at most 120 words in English on what happens in this chapter.",
		"`terms`: the names and special terms in the chapter (characters, places, organizations, skills, items, titles).",
		"Write `source` exactly as in the text, without grammatical particles or ruby readings, and give an English `rendering`.",
		"When a term is in the glossary below, use its rendering.",
		"`contentFlags.sexualContent`: `none`, `mild` or `explicit`.",
		"`contentFlags.minorsInSexualContent`: true when any sexual content involves a character who is or appears to be under 18.",
		"",
		"Glossary:",
		entries.length > 0 ? entries.join("\n") : "(empty)",
	].join("\n");
}
