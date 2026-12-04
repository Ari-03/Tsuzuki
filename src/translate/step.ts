// The translate step: which chapters are pending, what each is expected to
// cost, and the worker that translates one chapter end to end (ARCHITECTURE
// sections 4, 8 and 10).

import { costUsd } from "../core/pricing.ts";
import type { Job, Step, Worker } from "../core/run.ts";
import type { Workspace } from "../core/store.ts";
import {
	type ChapterRange,
	type EngineId,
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
import { looksLikeRefusal, runQc, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, rangeOf, translateStart } from "./chapters.ts";
import { buildChapterPrompt, buildPrefix } from "./prompt.ts";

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

/** Resolves an engine or throws `auth`, which pauses the run with the reason. */
function readyEngine(engines: EngineProvider, id: EngineId): Engine {
	const availability = engines(id);
	if (availability.kind === "ready") return availability.engine;
	throw new EngineError("auth", `${id} is unavailable: ${availability.reason}`, { engine: id });
}

/**
 * Packages translate or eval for the run controller. Jobs are the pending
 * chapters: in range and without a current row for the purpose (with
 * `retryFlagged`, flagged rows count as pending too). For eval, a current row
 * made by a different engine or model also counts as pending, so a second
 * eval with another model translates the holdout again. Throws when learn has
 * not run.
 */
export function translateStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	options: TranslateStepOptions,
): Step<ChapterJob> {
	const { store, config, paths } = workspace;
	const learned = workspace.loadLearned();
	if (!learned) throw new Error('Nothing learned yet. Run "tsuzuki learn" first.');
	const { purpose, choice } = options;
	const { prefix, prefixHash } = buildPrefix(learned, config);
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
		(purpose === "eval" && (current.engine !== choice.engine || current.model !== choice.model));
	const pending = inRange.filter((i) => isPending(store.currentTranslation(i, purpose)));
	const selected = options.limit === null ? pending : pending.slice(0, Math.max(0, options.limit));

	const prefixTokens = estimateTokens(prefix);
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
		const base = {
			rawIndex: chapter.index,
			purpose,
			runId,
			createdAt: new Date().toISOString(),
		};

		// Never sent to any engine, primary or fallback (section 10).
		if (store.getNotes(chapter.index)?.contentFlags.minorsInSexualContent) {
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
					reason: "minors-in-sexual-content",
				},
				[],
			);
			return { costUsd: 0, mark: "blocked" };
		}

		const previousRow = store.currentTranslation(chapter.index, purpose);
		const retryFindings: QcFinding[] =
			options.retryFlagged && previousRow?.status === "flagged" ? previousRow.findings : [];
		const { summaries, tailChars } = config.context;
		const prompt = buildChapterPrompt({
			prefix,
			prefixHash,
			learned,
			config,
			chapter,
			previous:
				chapter.index > 1 && tailChars > 0 ? store.getChapter("raw", chapter.index - 1) : null,
			summaries:
				summaries > 0 && chapter.index > 1
					? store.listNotes({ from: Math.max(1, chapter.index - summaries), to: chapter.index - 1 })
					: [],
			retryFindings,
		});
		const parts = {
			purpose,
			prefix: prompt.prefix,
			body: prompt.body,
			json: null,
			maxOutputTokens: config.maxOutputTokens,
			cacheTtl: config.cacheTtl,
		};
		const expectedChars = [...stripRuby(chapter.text).trim()].length * learned.lengthRatio;

		const results: EngineResult[] = [];
		const call = async (engineChoice: ModelChoice, engine: Engine) => {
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

		let result = await call(choice, readyEngine(engines, choice.engine));
		if (refusalOf(result, expectedChars) !== null && config.fallback) {
			const fallback = engines(config.fallback.engine);
			if (fallback.kind === "ready") result = await call(config.fallback, fallback.engine);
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
		if (purpose === "translate") {
			await writeChapterFile(
				paths.chaptersDir,
				{ index: chapter.index, title: chapter.title, markdown: text },
				rawCount,
			);
		}
		return { costUsd: totals.costUsd, mark: status };
	};

	return { jobs, worker, primeFirst: true };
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
