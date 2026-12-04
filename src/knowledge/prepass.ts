// The prepass: summary, terms and content flags for each raw chapter, written
// from the raw text by the cheap model (ARCHITECTURE section 4). Its `finish`
// fixes the glossary that translation then uses.

import type { Job, JobResult, Step } from "../core/run.ts";
import type { Store, Workspace } from "../core/store.ts";
import type { Chapter, ChapterRange, Glossary } from "../core/types.ts";
import { ledgerEntry, parseJsonReply, promptHash, requestFor } from "../engines/call.ts";
import type { Engine, EngineProvider } from "../engines/engine.ts";
import { refusesForMinors } from "../engines/gate.ts";
import { currentLearned, notesCurrent, staleLearned } from "./clearance.ts";
import { mergeTerms, type TermObservation } from "./glossary.ts";
import { isNotesReply, NOTES_SCHEMA } from "./schemas.ts";
import { emptyGlossary, engineFor, estimateUsd, isClean, LANGUAGE } from "./shared.ts";

/** The content check (section 10) for single raw chapters, on one engine. */
export type ContentCheck = {
	/** Length of the cached prefix, for estimates. */
	prefixChars: number;
	/**
	 * True when `hash` is the `promptHash` of a request that could check `chapter`
	 * now: with this prefix, or with the empty glossary learn and align --verify
	 * use when no bundle is current. Both are built from data sendable now, so
	 * their reply may be reused (ADR 0001).
	 */
	reuses: (chapter: Chapter, hash: string | null) => boolean;
	/**
	 * Checks one raw chapter: one notes call, its ledger row, then its notes.
	 * A chapter already blocked when the job starts (a copy of its text was
	 * flagged) is not sent and the job is `blocked`. A refusal naming minors, in a refusal or as plain text, was already
	 * flagged by the clearance gate (its subject is the chapter): nothing more
	 * is saved and the job is `refused`. A chapter blocked meanwhile (a copy
	 * of its text was flagged) drops the reply and the job is `blocked`. Any
	 * other refusal saves notes without summary or terms marked `checkRefused`,
	 * and the job is `refused`; otherwise it is `done`.
	 */
	checkChapter: (rawIndex: number, signal: AbortSignal) => Promise<JobResult>;
	/**
	 * Checks every chapter of `range` that has no notes, in order, even after one
	 * is flagged or refused, so no chapter of the range stays unchecked. Callers
	 * then decide with `isSendable` whether to send the range. Returns what the
	 * calls cost, and whether any price was estimated.
	 */
	checkRange: (
		range: ChapterRange,
		signal: AbortSignal,
	) => Promise<Pick<JobResult, "costUsd" | "costIsEstimate">>;
};

/**
 * Builds the content check on `engine` (the cheap choice). Its cached prefix,
 * built once, carries the human and manual entries of the bundle current at
 * `generation` (none without one), so new renderings stay consistent with the
 * human ones; prepass entries are left out so the prompt, and its hash, only
 * change with what learn or the owner wrote. Requests and notes carry
 * `generation`, and notes the `promptHash` of their request. Used by the
 * prepass, and by learn and align --verify before they send a chapter nobody
 * has checked.
 */
export function contentCheck(
	workspace: Workspace,
	engine: Engine,
	runId: number,
	generation: number,
): ContentCheck {
	const { store, config } = workspace;
	const lang = config.book.sourceLang;
	const prefixOf = (glossary: Glossary) =>
		prepassPrefix(LANGUAGE[lang], {
			...glossary,
			entries: glossary.entries.filter((e) => e.origin !== "prepass"),
		});
	const prefix = prefixOf(currentLearned(workspace, generation)?.glossary ?? emptyGlossary(lang));
	const prefixes = [prefix, prefixOf(emptyGlossary(lang))];
	const bodyOf = (chapter: Chapter) =>
		`Chapter ${chapter.index}: ${chapter.title}\n\n${chapter.text}`;
	const hashOf = (chapter: Chapter, p = prefix) => promptHash(config.cheap, p, bodyOf(chapter));

	const checkChapter = async (rawIndex: number, signal: AbortSignal): Promise<JobResult> => {
		const chapter = store.getChapter("raw", rawIndex);
		if (!chapter) throw new Error(`Raw chapter ${rawIndex} is not in the database`);
		// Blocked while the job waited (a copy of its text was flagged): never sent.
		const stored = store.getNotes(rawIndex);
		if (stored !== null && !isClean(stored))
			return { costUsd: 0, costIsEstimate: false, mark: "blocked" };
		const request = requestFor(config.cheap, {
			purpose: "prepass",
			prefix,
			body: bodyOf(chapter),
			json: NOTES_SCHEMA,
			maxOutputTokens: config.maxOutputTokens,
			cacheTtl: config.cacheTtl,
			generation,
			subjects: [{ from: chapter.index, to: chapter.index }],
		});
		const result = await engine.complete(request, signal);
		store.addLedger([ledgerEntry(result, { runId, purpose: "prepass", rawIndex: chapter.index })]);
		// Blocked by now (the gate flagged a minors refusal, or a copy of the text was flagged):
		// the reply is dropped, and the chapter is never asked again.
		const now = store.getNotes(chapter.index);
		if (now !== null && !isClean(now)) {
			const mark = refusesForMinors(request, result) ? "refused" : "blocked";
			return { costUsd: result.costUsd, costIsEstimate: result.costIsEstimate, mark };
		}
		if (result.kind === "refusal") {
			// Never asked again (that would pay again and fail again): the chapter stays blocked.
			store.saveNotes({
				rawIndex: chapter.index,
				summary: "",
				terms: [],
				// sexualContent is unknown; the flag blocks the chapter regardless.
				contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: true },
				model: result.model,
				generation,
				promptHash: hashOf(chapter),
			});
			return { costUsd: result.costUsd, costIsEstimate: result.costIsEstimate, mark: "refused" };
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
			generation,
			promptHash: hashOf(chapter),
		});
		return { costUsd: result.costUsd, costIsEstimate: result.costIsEstimate, mark: "done" };
	};

	return {
		prefixChars: prefix.length,
		reuses: (chapter, hash) => prefixes.some((p) => hashOf(chapter, p) === hash),
		checkChapter,
		async checkRange(range, signal) {
			const spent = { costUsd: 0, costIsEstimate: false };
			for (let index = range.from; index <= range.to; index++) {
				if (store.getNotes(index) !== null) continue;
				const { costUsd, costIsEstimate } = await checkChapter(index, signal);
				spent.costUsd += costUsd;
				spent.costIsEstimate ||= costIsEstimate;
			}
			return spent;
		},
	};
}

/**
 * Builds the prepass step over `range`, or by default from
 * `meta.holdout_raw_from - context.summaries` (at least 1) to the last raw
 * chapter. It reads the clearance generation first and throws `staleLearned`
 * unless the bundle is current. Clean notes built at another generation are
 * restamped without a call when a prompt they could be asked with now has
 * their `promptHash` (`ContentCheck.reuses`); the rest are jobs, one `checkChapter` call each, with
 * the chapters without notes. Flagged or refused notes are never asked again.
 * The glossary is the cached prefix, so the first job primes it. `finish`
 * merges `prepassObservations` into the current bundle's glossary as
 * provisional prepass entries, so the cheap model's renderings of training
 * chapters never compete with the human ones; existing prepass entries are
 * rebuilt from those notes alone. Throws when the cheap engine is unavailable.
 */
export function prepassStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	range: ChapterRange | null,
): Step<Job> {
	const { store, config } = workspace;
	const engine = engineFor(engines, config.cheap);
	const generation = store.clearance();
	const learned = currentLearned(workspace, generation);
	if (!learned) throw staleLearned(store);
	const span = range ?? { from: prepassFrom(workspace), to: store.chapterCount("raw") };
	const check = contentCheck(workspace, engine, runId, generation);

	// Notes count as done unless the chapter is clean and its notes are stale under a prompt
	// that cannot be sent now: those are asked again.
	const noted = new Set<number>();
	for (const notes of store.listNotes(span)) {
		if (isClean(notes) && notes.generation !== generation) {
			const chapter = store.getChapter("raw", notes.rawIndex);
			if (!chapter || !check.reuses(chapter, notes.promptHash)) continue;
			store.saveNotes({ ...notes, generation });
		}
		noted.add(notes.rawIndex);
	}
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
			lengthRatio: learned.lengthRatio,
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
			const current = currentLearned(workspace, generation);
			if (!current) throw staleLearned(store);
			const observations = prepassObservations(store, generation);
			workspace.saveLearned(
				{ glossary: mergeTerms(observations, current.glossary, "prepass") },
				generation,
			);
		},
	};
}

/**
 * First raw chapter of the prepass's default range: the holdout start minus
 * `context.summaries` (so the first held-out chapter has its summaries), at least 1.
 */
export function prepassFrom(workspace: Workspace): number {
	return Math.max(1, holdoutFromOf(workspace.store) - workspace.config.context.summaries);
}

// The first holdout raw chapter, or 1 when no split is saved.
function holdoutFromOf(store: Store): number {
	const parsed = Number.parseInt(store.getMeta("holdout_raw_from") ?? "", 10);
	return Number.isNaN(parsed) ? 1 : parsed;
}

// What the prepass merges: the terms of notes current at `generation` at or after the holdout start.
function prepassObservations(store: Store, generation: number): TermObservation[] {
	const holdoutFrom = holdoutFromOf(store);
	return store
		.listNotes()
		.filter((notes) => notes.rawIndex >= holdoutFrom && notesCurrent(notes, generation))
		.flatMap((notes) => notes.terms.map((term) => ({ term, rawIndex: notes.rawIndex })));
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
