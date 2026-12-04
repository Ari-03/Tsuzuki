// The translate step: which chapters are pending, what each is expected to
// cost, and the worker that translates one chapter end to end (ARCHITECTURE
// sections 4, 8 and 10).

import { costUsd } from "../core/pricing.ts";
import type { Job, Step, Worker } from "../core/run.ts";
import type { Store, Workspace } from "../core/store.ts";
import {
	type ChapterNotes,
	type ChapterRange,
	type EngineId,
	type Learned,
	type ModelChoice,
	type QcFinding,
	type Translation,
	type Usage,
	ZERO_USAGE,
} from "../core/types.ts";
import { ledgerEntry, requestFor } from "../engines/call.ts";
import {
	type Engine,
	EngineError,
	type EngineProvider,
	type EngineResult,
} from "../engines/engine.ts";
import { retrying } from "../engines/factory.ts";
import { writeChapterFile } from "../ingest/index.ts";
import { isClean, isSendable, MINORS_REFUSAL, sendableGlossary } from "../knowledge/index.ts";
import { looksLikeRefusal, runQc, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, rangeOf, translateStart } from "./chapters.ts";
import { buildChapterPrompt, buildPrefix, type ChapterPromptInput } from "./prompt.ts";

/** A translate or eval job: one raw chapter. */
export type ChapterJob = Job & { rawIndex: number };

/** Options of one translate or eval invocation. */
export type TranslateStepOptions = {
	purpose: "translate" | "eval";
	/** Raw chapters to consider. Null: the default range for the purpose. */
	range: ChapterRange | null;
	/** At most this many jobs. Null: no limit. */
	limit: number | null;
	/** Also retranslate chapters whose current row is flagged. */
	retryFlagged: boolean;
	choice: ModelChoice;
};

// Rough token counts for the estimate (section 8). Only the order of magnitude matters.
const TOKENS_PER_SOURCE_CHAR = 1.2;
const ENGLISH_CHARS_PER_TOKEN = 3.5;
const OUTPUT_MARGIN = 1.3;
const TOKENS_PER_SUMMARY = 200;
const BODY_FIXED_TOKENS = 200;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

function estimateTokens(text: string): number {
	const cjk = text.match(CJK_CHAR)?.length ?? 0;
	return Math.ceil(
		cjk * TOKENS_PER_SOURCE_CHAR + ([...text].length - cjk) / ENGLISH_CHARS_PER_TOKEN,
	);
}

const sumUsage = (results: EngineResult[]): Usage =>
	results.reduce(
		(sum, { usage }) => ({
			inputUncached: sum.inputUncached + usage.inputUncached,
			cacheRead: sum.cacheRead + usage.cacheRead,
			cacheWriteShort: sum.cacheWriteShort + usage.cacheWriteShort,
			cacheWriteLong: sum.cacheWriteLong + usage.cacheWriteLong,
			output: sum.output + usage.output,
			reasoning: sum.reasoning + usage.reasoning,
		}),
		ZERO_USAGE,
	);

/** True when two choices name the same configuration: engine, model, effort and thinking. */
export const sameChoice = (a: ModelChoice, b: ModelChoice) =>
	a.engine === b.engine &&
	a.model === b.model &&
	a.effort === b.effort &&
	a.thinking === b.thinking;

// Saved examples are loaded as untyped JSON; files learned before `raw` existed lack it.
// A range counts only with positive integer bounds in order.
const isRange = (value: unknown): value is ChapterRange => {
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
 * `learned` without the examples that are not sendable: any raw chapter of
 * the example's aligned group flagged, refused by the check, or unchecked, or
 * no valid `raw` range containing the example's own chapter (older learned
 * files have none). The prefix never carries them. Covers workspaces learned
 * before learn checked its chapters, and a chapter flagged after learn.
 */
function withSendableExamples(store: Store, learned: Learned): Learned {
	return {
		...learned,
		examples: learned.examples.filter(
			(e) =>
				isRange(e.raw) &&
				e.raw.from <= e.rawIndex &&
				e.rawIndex <= e.raw.to &&
				isSendable(store, e.raw),
		),
	};
}

/**
 * What of `learned` may be sent right now: the sendable examples, the glossary
 * with its prepass entries rebuilt from clean notes (`sendableGlossary`), and
 * the voices of characters still in that glossary. A term or voice taken from
 * a chapter flagged later never reaches a prompt, even before the next prepass.
 */
export function sendableLearned(store: Store, learned: Learned): Learned {
	const glossary = sendableGlossary(store, learned.glossary);
	const sources = new Set(glossary.entries.map((e) => e.source));
	return {
		...withSendableExamples(store, learned),
		glossary,
		voices: learned.voices.filter((v) => sources.has(v.source)),
	};
}

/**
 * Why a chapter's notes block it, or null when they are clean. Throws when
 * they are missing: such a chapter is never a job, and nothing is sent for it.
 */
function blockedReasonOf(notes: ChapterNotes | null, rawIndex: number) {
	if (!notes) throw new Error(`Raw chapter ${rawIndex} has no prepass notes`);
	if (notes.contentFlags.minorsInSexualContent) return "minors-in-sexual-content";
	if (notes.contentFlags.checkRefused) return "content-check-refused";
	return null;
}

/** Resolves an engine or throws `auth`, which pauses the run with the reason. */
function readyEngine(engines: EngineProvider, id: EngineId): Engine {
	const availability = engines(id);
	if (availability.kind === "ready") return availability.engine;
	throw new EngineError("auth", `${id} is unavailable: ${availability.reason}`, { engine: id });
}

/**
 * Packages translate or eval for the run controller. Pending chapters are in
 * range and without a current row for the purpose (with `retryFlagged`,
 * flagged rows count as pending too). For eval, a current row requested with
 * a different choice (engine, model, effort or thinking) also counts as
 * pending, so a second eval with another configuration translates the holdout
 * again. Jobs are the pending chapters the prepass has checked; pending
 * chapters without notes are left out and listed in `needsPrepass`, because
 * the minors check has not run on them. Throws when learn has not run, or when
 * human chapters are imported but not aligned (reimport clears the alignment).
 */
export function translateStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	options: TranslateStepOptions,
): Step<ChapterJob> & { needsPrepass: number[] } {
	const { store, config, paths } = workspace;
	const saved = workspace.loadLearned();
	if (!saved) throw new Error('Nothing learned yet. Run "tsuzuki learn" first.');
	const { lengthRatio } = saved;
	// Without an alignment every human-covered chapter would look pending and be paid for.
	if (store.chapterCount("human") > 0 && store.getAlignment().length === 0) {
		throw new Error('The human chapters are not aligned. Run "tsuzuki align" first.');
	}
	const { purpose, choice } = options;
	// What is sendable right now and its prefix, checked before every attempt: a chapter
	// flagged mid-run (a minors refusal in an earlier or concurrent job) drops its example,
	// its prepass terms and their voices from the next attempt. The prefix and its hash are
	// rebuilt only when the examples, voices or glossary change (rebuilt glossary entries
	// are new objects each time, so they are compared by content).
	const sameItems = <T>(a: T[], b: T[]) => a.length === b.length && a.every((x, i) => x === b[i]);
	const sendableNow = () => {
		const learned = sendableLearned(store, saved);
		return { learned, glossaryKey: JSON.stringify(learned.glossary.entries) };
	};
	const initial = sendableNow();
	let current = { ...initial, ...buildPrefix(initial.learned, config) };
	const prefixNow = () => {
		const now = sendableNow();
		const same =
			sameItems(now.learned.examples, current.learned.examples) &&
			sameItems(now.learned.voices, current.learned.voices) &&
			now.glossaryKey === current.glossaryKey;
		if (!same) current = { ...now, ...buildPrefix(now.learned, config) };
		return current;
	};
	const rawCount = store.chapterCount("raw");

	const candidates =
		purpose === "eval"
			? holdoutRawIndexes(store)
			: rangeOf(translateStart(store.getAlignment()), rawCount);
	const inRange = candidates.filter(
		(i) =>
			i >= 1 &&
			i <= rawCount &&
			(!options.range || (i >= options.range.from && i <= options.range.to)),
	);
	const isPending = (current: Translation | null) =>
		current === null ||
		(options.retryFlagged && current.status === "flagged") ||
		(purpose === "eval" && !sameChoice(current.requested, choice));
	const pending = inRange.filter((i) => isPending(store.currentTranslation(i, purpose)));
	const needsPrepass = pending.filter((i) => store.getNotes(i) === null);
	const checked = pending.filter((i) => !needsPrepass.includes(i));
	const selected = options.limit === null ? checked : checked.slice(0, Math.max(0, options.limit));

	const prefixTokens = estimateTokens(current.prefix);
	const bodyOverhead =
		config.context.tailChars * TOKENS_PER_SOURCE_CHAR +
		config.context.summaries * TOKENS_PER_SUMMARY +
		BODY_FIXED_TOKENS;
	const charsOf = new Map(store.listChapters("raw").map((c) => [c.index, c.charCount]));
	const jobs = selected.map((rawIndex): ChapterJob => {
		const chars = charsOf.get(rawIndex) ?? 0;
		const estimateUsd = costUsd(choice.model, {
			...ZERO_USAGE,
			cacheRead: prefixTokens,
			inputUncached: Math.ceil(chars * TOKENS_PER_SOURCE_CHAR + bodyOverhead),
			output: Math.ceil((OUTPUT_MARGIN * chars * lengthRatio) / ENGLISH_CHARS_PER_TOKEN),
		});
		return { id: `raw:${rawIndex}`, label: `ch ${rawIndex}`, estimateUsd, rawIndex };
	});

	const save = (translation: Translation, results: EngineResult[]) =>
		store.saveTranslation(
			translation,
			results.map((r) => ledgerEntry(r, { runId, purpose, rawIndex: translation.rawIndex })),
		);

	// Translates one chapter: blocked check, primary call, one fallback retry on refusal, QC, save.
	const worker: Worker<ChapterJob> = async (job, signal) => {
		const chapter = store.getChapter("raw", job.rawIndex);
		if (!chapter) throw new Error(`Raw chapter ${job.rawIndex} is not in the database`);
		const notes = store.getNotes(chapter.index);
		const base = {
			rawIndex: chapter.index,
			purpose,
			runId,
			requested: choice,
			createdAt: new Date().toISOString(),
		};
		const results: EngineResult[] = [];
		const totalsOf = (last: EngineResult | null) => ({
			...base,
			engine: last?.engine ?? choice.engine,
			model: last?.model ?? choice.model,
			attempts: results.length,
			usage: sumUsage(results),
			costUsd: results.reduce((sum, r) => sum + r.costUsd, 0),
			costIsEstimate: results.some((r) => r.costIsEstimate),
		});
		const saveBlocked = (
			reason: "minors-in-sexual-content" | "content-check-refused",
			last: EngineResult | null,
		) => {
			const totals = totalsOf(last);
			save({ ...totals, status: "blocked", reason }, results);
			return { costUsd: totals.costUsd, mark: "blocked" as const };
		};

		// Never sent to any engine, primary or fallback (section 10).
		const blockedReason = blockedReasonOf(notes, chapter.index);
		if (blockedReason) return saveBlocked(blockedReason, null);

		const previousRow = store.currentTranslation(chapter.index, purpose);
		const retryFindings: QcFinding[] =
			options.retryFlagged && previousRow?.status === "flagged" ? previousRow.findings : [];
		// Built per attempt from what is sendable then: a neighbour or an example's chapter
		// blocked meanwhile (concurrent jobs) must not reach a retry or the fallback through
		// the context or the prefix.
		const promptNow = () => {
			const { learned, prefix, prefixHash } = prefixNow();
			return buildChapterPrompt({
				prefix,
				prefixHash,
				learned,
				config,
				chapter,
				...contextOf(workspace, chapter.index),
				retryFindings,
			});
		};
		const expectedChars = [...stripRuby(chapter.text).trim()].length * lengthRatio;

		// One call, retried on slow-down and transient errors (`retrying`; the factory's
		// `withRetries` leaves translate and eval calls to this). Each attempt checks this
		// chapter's notes and builds its prompt right before it is sent, so an attempt after
		// a backoff never carries what was blocked during it. Null when the chapter itself
		// is no longer clean: nothing more is sent. Otherwise the result with the prompt
		// that produced it.
		const call = async (engineChoice: ModelChoice, engine: Engine) => {
			try {
				const sent = await retrying(
					async () => {
						if (!isClean(store.getNotes(chapter.index))) return null;
						const prompt = promptNow();
						const request = requestFor(engineChoice, {
							purpose,
							prefix: prompt.prefix,
							body: prompt.body,
							json: null,
							maxOutputTokens: config.maxOutputTokens,
							cacheTtl: config.cacheTtl,
						});
						return { result: await engine.complete(request, signal), prompt };
					},
					signal,
					engine.id,
				);
				if (sent) results.push(sent.result);
				return sent;
			} catch (error) {
				// Calls already answered were billed; keep them in the ledger even though nothing is saved.
				if (results.length > 0) {
					store.addLedger(
						results.map((r) => ledgerEntry(r, { runId, purpose, rawIndex: chapter.index })),
					);
				}
				throw error;
			}
		};

		// A refusal that names minors is final: no fallback, and the chapter is saved as blocked.
		const minorsRefusal = (r: EngineResult) => {
			const refusal = refusalOf(r, expectedChars);
			return refusal !== null && MINORS_REFUSAL.test(r.kind === "ok" ? r.text : refusal);
		};
		const primary = await call(choice, readyEngine(engines, choice.engine));
		// The answered call whose result is saved, with the prompt (and prefix hash) it used.
		let final = primary;
		const fallbackChoice = config.fallback;
		if (
			primary &&
			refusalOf(primary.result, expectedChars) !== null &&
			!minorsRefusal(primary.result) &&
			fallbackChoice &&
			fallbackChoice.engine !== choice.engine &&
			// A chapter flagged by a concurrent job while the primary call ran gets no fallback.
			isClean(store.getNotes(chapter.index))
		) {
			const fallback = engines(fallbackChoice.engine);
			if (fallback.kind === "ready") {
				final = (await call(fallbackChoice, fallback.engine)) ?? primary;
			}
		}

		const last = final?.result ?? null;
		if (results.some(minorsRefusal)) {
			// Flag the notes like the prepass would, so every guard above and contextOf honour
			// the block until the raw text changes (reimport deletes the notes). Notes flagged
			// meanwhile are already saved and are not overwritten.
			const now = store.getNotes(chapter.index);
			if (now && !now.contentFlags.minorsInSexualContent) {
				store.saveNotes({
					...now,
					contentFlags: { ...now.contentFlags, minorsInSexualContent: true },
				});
			}
			return saveBlocked("minors-in-sexual-content", last);
		}
		// Blocked meanwhile by a concurrent job: before an attempt (nothing more was sent), or
		// while a refused call ran (no fallback, or the fallback stopped before sending).
		const notesNow = store.getNotes(chapter.index);
		const blockedNow = notesNow ? blockedReasonOf(notesNow, chapter.index) : null;
		if (blockedNow && (!final || refusalOf(final.result, expectedChars) !== null)) {
			return saveBlocked(blockedNow, last);
		}
		if (!final) throw new Error(`Raw chapter ${chapter.index} was not sent`);

		const { result, prompt } = final;
		const totals = totalsOf(result);
		const refusal = refusalOf(result, expectedChars);
		if (result.kind === "refusal" || refusal !== null) {
			save(
				{
					...totals,
					status: "refused",
					refusedBy: results.map((r) => r.engine),
					detail: results
						.map((r) => `${r.engine} ${r.model}: ${refusalOf(r, expectedChars)}`)
						.join("; "),
				},
				results,
			);
			return { costUsd: totals.costUsd, mark: "refused" };
		}

		const text = result.text;
		const findings = runQc({
			source: chapter.text,
			output: text,
			matched: prompt.matched,
			lengthRatio,
			truncated: result.kind === "truncated",
			qc: config.qc,
		});
		const status = findings.some((f) => f.severity === "flag") ? "flagged" : "done";
		save({ ...totals, status, text, findings, prefixHash: prompt.prefixHash }, results);
		// The saved row is the result. A failed file write must not rerun the paid call;
		// export rewrites every chapter file from the saved text.
		if (purpose === "translate") {
			await writeChapterFile(
				paths.chaptersDir,
				{ index: chapter.index, title: chapter.title, markdown: text },
				rawCount,
			).catch(() => undefined);
		}
		return { costUsd: totals.costUsd, mark: status };
	};

	return { jobs, worker, primeFirst: true, needsPrepass };
}

/**
 * Context for a chapter's prompt: the previous raw chapter (for its tail) and
 * the previous chapters' notes (for summaries). Leaves out every chapter
 * without clean notes (unchecked, check refused, or flagged for minors by the
 * prepass or a provider's refusal), so blocked text never reaches an engine
 * through a neighbour.
 */
export function contextOf(
	workspace: Workspace,
	rawIndex: number,
): Pick<ChapterPromptInput, "previous" | "summaries"> {
	const { store, config } = workspace;
	const { summaries, tailChars } = config.context;
	return {
		previous:
			rawIndex > 1 && tailChars > 0 && isClean(store.getNotes(rawIndex - 1))
				? store.getChapter("raw", rawIndex - 1)
				: null,
		summaries:
			summaries > 0 && rawIndex > 1
				? store
						.listNotes({ from: Math.max(1, rawIndex - summaries), to: rawIndex - 1 })
						.filter(isClean)
				: [],
	};
}

/**
 * Why a result counts as a refusal, or null when it does not: a refusal
 * result, or an `ok` reply that reads like one (section 10).
 */
function refusalOf(result: EngineResult, expectedChars: number): string | null {
	if (result.kind === "refusal") {
		return result.category ? `${result.detail} (${result.category})` : result.detail;
	}
	if (result.kind === "ok") return looksLikeRefusal(result.text, expectedChars);
	return null;
}
