// The translate step: which chapters are pending, what each is expected to
// cost, and the worker that translates one chapter end to end (ARCHITECTURE
// sections 4, 8 and 10).

import { costUsd } from "../core/pricing.ts";
import type { Job, Step, Worker } from "../core/run.ts";
import type { Store, Workspace } from "../core/store.ts";
import {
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
import { writeChapterFile } from "../ingest/index.ts";
import { isClean, isSendable, MINORS_REFUSAL } from "../knowledge/index.ts";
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
const isRange = (value: unknown): value is ChapterRange =>
	typeof value === "object" &&
	value !== null &&
	"from" in value &&
	"to" in value &&
	Number.isInteger(value.from) &&
	Number.isInteger(value.to);

/**
 * `learned` without the examples that are not sendable: any raw chapter of
 * the example's aligned group flagged, refused by the check, or unchecked, or
 * no `raw` range saved at all (older learned files). The prefix never carries
 * them. Covers workspaces learned before learn checked its chapters, and a
 * chapter flagged after learn.
 */
export function withSendableExamples(store: Store, learned: Learned): Learned {
	return {
		...learned,
		examples: learned.examples.filter((e) => isRange(e.raw) && isSendable(store, e.raw)),
	};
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
	const learned = withSendableExamples(store, saved);
	// Without an alignment every human-covered chapter would look pending and be paid for.
	if (store.chapterCount("human") > 0 && store.getAlignment().length === 0) {
		throw new Error('The human chapters are not aligned. Run "tsuzuki align" first.');
	}
	const { purpose, choice } = options;
	// The prefix with the examples sendable right now, checked before every call: a chapter
	// flagged mid-run (a minors refusal in an earlier or concurrent job) drops its example
	// from the next call. Rebuilt, with its hash, only when the example set changes.
	let current = { examples: learned.examples, ...buildPrefix(learned, config) };
	const prefixNow = () => {
		const { examples } = withSendableExamples(store, saved);
		const same =
			examples.length === current.examples.length &&
			examples.every((e, i) => e === current.examples[i]);
		if (!same) current = { examples, ...buildPrefix({ ...learned, examples }, config) };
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
			output: Math.ceil((OUTPUT_MARGIN * chars * learned.lengthRatio) / ENGLISH_CHARS_PER_TOKEN),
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
		if (!notes) throw new Error(`Raw chapter ${job.rawIndex} has no prepass notes`);
		const base = {
			rawIndex: chapter.index,
			purpose,
			runId,
			requested: choice,
			createdAt: new Date().toISOString(),
		};

		// Never sent to any engine, primary or fallback (section 10).
		const blockedReason = notes.contentFlags.minorsInSexualContent
			? "minors-in-sexual-content"
			: notes.contentFlags.checkRefused
				? "content-check-refused"
				: null;
		if (blockedReason) {
			save(
				{
					...base,
					engine: choice.engine,
					model: choice.model,
					attempts: 0,
					usage: ZERO_USAGE,
					costUsd: 0,
					costIsEstimate: false,
					status: "blocked",
					reason: blockedReason,
				},
				[],
			);
			return { costUsd: 0, mark: "blocked" };
		}

		const previousRow = store.currentTranslation(chapter.index, purpose);
		const retryFindings: QcFinding[] =
			options.retryFlagged && previousRow?.status === "flagged" ? previousRow.findings : [];
		// Built per call: a neighbour or an example's chapter blocked while the primary call
		// ran (concurrent jobs) must not reach the fallback through the context or the prefix.
		const promptNow = () => {
			const { prefix, prefixHash } = prefixNow();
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
		const partsOf = (p: ReturnType<typeof promptNow>) => ({
			purpose,
			prefix: p.prefix,
			body: p.body,
			json: null,
			maxOutputTokens: config.maxOutputTokens,
			cacheTtl: config.cacheTtl,
		});
		const prompt = promptNow();
		// The prefix hash of the call whose result is saved.
		let prefixHash = prompt.prefixHash;
		const expectedChars = [...stripRuby(chapter.text).trim()].length * learned.lengthRatio;

		const results: EngineResult[] = [];
		const call = async (engineChoice: ModelChoice, engine: Engine, parts = partsOf(prompt)) => {
			try {
				const result = await engine.complete(requestFor(engineChoice, parts), signal);
				results.push(result);
				return result;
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
		let result = await call(choice, readyEngine(engines, choice.engine));
		const fallbackChoice = config.fallback;
		// Set when a concurrent job flagged this chapter for minors while the primary call ran.
		let flaggedMeanwhile = false;
		if (
			refusalOf(result, expectedChars) !== null &&
			!minorsRefusal(result) &&
			fallbackChoice &&
			fallbackChoice.engine !== choice.engine
		) {
			flaggedMeanwhile = store.getNotes(chapter.index)?.contentFlags.minorsInSexualContent === true;
			const fallback = engines(fallbackChoice.engine);
			if (fallback.kind === "ready" && !flaggedMeanwhile) {
				const fallbackPrompt = promptNow();
				prefixHash = fallbackPrompt.prefixHash;
				result = await call(fallbackChoice, fallback.engine, partsOf(fallbackPrompt));
			}
		}

		const totals = {
			...base,
			engine: result.engine,
			model: result.model,
			attempts: results.length,
			usage: sumUsage(results),
			costUsd: results.reduce((sum, r) => sum + r.costUsd, 0),
			costIsEstimate: results.some((r) => r.costIsEstimate),
		};

		if (flaggedMeanwhile || results.some(minorsRefusal)) {
			// Flag the notes like the prepass would, so every guard above and contextOf honour
			// the block until the raw text changes (reimport deletes the notes). Notes flagged
			// meanwhile are already saved and are not overwritten with this stale copy.
			if (!flaggedMeanwhile) {
				store.saveNotes({
					...notes,
					contentFlags: { ...notes.contentFlags, minorsInSexualContent: true },
				});
			}
			save({ ...totals, status: "blocked", reason: "minors-in-sexual-content" }, results);
			return { costUsd: totals.costUsd, mark: "blocked" };
		}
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
			lengthRatio: learned.lengthRatio,
			truncated: result.kind === "truncated",
			qc: config.qc,
		});
		const status = findings.some((f) => f.severity === "flag") ? "flagged" : "done";
		save({ ...totals, status, text, findings, prefixHash }, results);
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
