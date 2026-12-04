// The prepass: summary, terms and content flags for each raw chapter, written
// from the raw text by the cheap model (ARCHITECTURE section 4). Its `finish`
// fixes the glossary that translation then uses.

import type { Job, JobResult, Step } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import type { ChapterRange, Glossary } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, requestFor } from "../engines/call.ts";
import type { Engine, EngineProvider } from "../engines/engine.ts";
import { mergeTerms } from "./glossary.ts";
import { isNotesReply, NOTES_SCHEMA } from "./schemas.ts";
import {
	basisOf,
	holdoutFromOf,
	notesCleared,
	prepassObservations,
	sendableGlossary,
} from "./sendable.ts";
import {
	chapterBasis,
	DEFAULT_LENGTH_RATIO,
	emptyGlossary,
	engineFor,
	estimateUsd,
	isClean,
	joinBasis,
	LANGUAGE,
	MINORS_REFUSAL,
} from "./shared.ts";

/** The content check (section 10) for single raw chapters, on one engine. */
export type ContentCheck = {
	/** Length of the cached prefix, for estimates. */
	prefixChars: number;
	/**
	 * Checks one raw chapter: one notes call, its ledger row, then its notes.
	 * A refusal saves notes without summary or terms that block the chapter:
	 * `minorsInSexualContent` when the reason names minors, else `checkRefused`.
	 * Marks the job `refused` then, otherwise `done`.
	 */
	checkChapter: (rawIndex: number, signal: AbortSignal) => Promise<JobResult>;
	/**
	 * Checks every chapter of `range` that has no notes, in order, even after one
	 * is flagged or refused, so no chapter of the range stays unchecked. Callers
	 * then decide with `isSendable` whether to send the range. Returns what the
	 * calls cost.
	 */
	checkRange: (range: ChapterRange, signal: AbortSignal) => Promise<number>;
};

/**
 * Builds the content check on `engine` (the cheap choice). Its cached prefix
 * carries the human and manual entries of the saved glossary, as
 * `sendableGlossary` gives them right before each call, so new renderings
 * stay consistent with the human ones. Prepass entries are left out: a
 * rendering the notes copied from one would outlive its chapter being
 * flagged. The notes record the chapter and that glossary's basis. Used by
 * the prepass, and by learn and align --verify before they send a chapter
 * nobody has checked.
 */
export function contentCheck(workspace: Workspace, engine: Engine, runId: number): ContentCheck {
	const { store, config } = workspace;
	const lang = config.book.sourceLang;
	const prefixNow = () => {
		const saved = workspace.loadLearned()?.glossary ?? emptyGlossary(lang);
		const { entries } = sendableGlossary(store, saved);
		const glossary = { ...saved, entries: entries.filter((e) => e.origin !== "prepass") };
		return {
			prefix: prepassPrefix(LANGUAGE[lang], glossary),
			basis: joinBasis(...glossary.entries.map(basisOf)),
		};
	};

	const checkChapter = async (rawIndex: number, signal: AbortSignal): Promise<JobResult> => {
		const chapter = store.getChapter("raw", rawIndex);
		if (!chapter) throw new Error(`Raw chapter ${rawIndex} is not in the database`);
		const { prefix, basis } = prefixNow();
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
		store.addLedger([ledgerEntry(result, { runId, purpose: "prepass", rawIndex: chapter.index })]);
		if (result.kind === "refusal") {
			// Never asked again (that would pay again and fail again): the chapter stays blocked.
			const minors = MINORS_REFUSAL.test(`${result.detail} ${result.category ?? ""}`);
			store.saveNotes({
				rawIndex: chapter.index,
				summary: "",
				terms: [],
				// sexualContent is unknown; both other flags block the chapter regardless.
				contentFlags: {
					sexualContent: "none",
					minorsInSexualContent: minors,
					checkRefused: !minors,
				},
				model: result.model,
				basis: chapterBasis(chapter.index),
			});
			return { costUsd: result.costUsd, mark: "refused" };
		}
		const notes = parseJsonReply(result, isNotesReply);
		store.saveNotes({
			rawIndex: chapter.index,
			summary: notes.summary.trim(),
			terms: notes.terms,
			contentFlags: {
				sexualContent: notes.contentFlags.sexualContent,
				minorsInSexualContent: notes.contentFlags.minorsInSexualContent,
				checkRefused: false,
			},
			model: result.model,
			basis: joinBasis(chapterBasis(chapter.index), basis),
		});
		return { costUsd: result.costUsd, mark: "done" };
	};

	return {
		prefixChars: prefixNow().prefix.length,
		checkChapter,
		async checkRange(range, signal) {
			let costUsd = 0;
			for (let index = range.from; index <= range.to; index++) {
				if (store.getNotes(index) === null) costUsd += (await checkChapter(index, signal)).costUsd;
			}
			return costUsd;
		},
	};
}

/**
 * Builds the prepass step over `range`, or by default from
 * `meta.holdout_raw_from - context.summaries` (at least 1) to the last raw
 * chapter. One job per chapter without notes, or with clean notes whose basis
 * is no longer cleared (`notesCleared`), each a `checkChapter` call. Flagged
 * or refused notes are never asked again. The
 * glossary is the cached prefix, so the first job primes it. `finish` merges
 * the terms of clean stored notes at or after `meta.holdout_raw_from` (all
 * clean notes when it is unset) into the glossary as provisional prepass
 * entries, so the cheap model's renderings of training chapters never compete
 * with the human ones and a flagged chapter's source terms never reach a
 * prompt; notes whose basis is not cleared give no terms (`prepassObservations`).
 * Existing prepass entries are recomputed from those notes too, so one seen
 * only in a chapter flagged since is dropped and the rest are recounted.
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
	const holdoutFrom = holdoutFromOf(store);
	const span = range ?? {
		from: Math.max(1, holdoutFrom - config.context.summaries),
		to: store.chapterCount("raw"),
	};
	const check = contentCheck(workspace, engine, runId);
	const lengthRatio = workspace.loadLearned()?.lengthRatio ?? DEFAULT_LENGTH_RATIO;

	// Notes count as done unless the chapter is clean but its summary and terms are withheld
	// (saved without a basis, or built from a glossary entry flagged since): those are asked again.
	const noted = new Set(
		store
			.listNotes(span)
			.filter((n) => !isClean(n) || notesCleared(store, n))
			.map((n) => n.rawIndex),
	);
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
			prefixChars: check.prefixChars,
			sourceChars: c.charCount,
			lengthRatio,
		}),
	}));

	return {
		jobs,
		primeFirst: true,
		worker: async (job, signal) => {
			const info = pending.get(job.id);
			if (!info) throw new Error(`Unknown prepass job ${job.id}`);
			return check.checkChapter(info.index, signal);
		},
		finish: async () => {
			const current = workspace.loadLearned()?.glossary ?? emptyGlossary(lang);
			workspace.saveLearned({
				glossary: mergeTerms(prepassObservations(store), current, "prepass"),
			});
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
