// The translate step: which chapters are pending, which stale rows are
// restamped for free (ADR 0002), what each job is expected to cost, and the
// worker that translates one chapter end to end (ARCHITECTURE sections 4, 8
// and 10).

import { costUsd, type ModelId } from "../core/pricing.ts";
import type { Job, Step, Worker } from "../core/run.ts";
import type { SavedTranslation, Workspace } from "../core/store.ts";
import {
	type Chapter,
	type ChapterNotes,
	type ChapterRange,
	type EngineId,
	type ModelChoice,
	type QcFinding,
	type Translation,
	type Usage,
	ZERO_USAGE,
} from "../core/types.ts";
import { ledgerEntry, refusalKey, requestFor } from "../engines/call.ts";
import {
	type Engine,
	EngineError,
	type EngineProvider,
	type EngineRequest,
	type EngineResult,
} from "../engines/engine.ts";
import { recordMinorsRefusal } from "../engines/gate.ts";
import {
	currentLearned,
	isClean,
	MINORS_REFUSAL,
	notesCurrent,
	requestCostUsd,
	staleLearned,
} from "../knowledge/index.ts";
import { looksLikeRefusal, runQc, stripRuby } from "../text/index.ts";
import { holdoutRawIndexes, rangeOf, translateStart } from "./chapters.ts";
import { writeChapterOutput } from "./output.ts";
import { buildChapterPrompt, buildPrefix, type ChapterPromptInput } from "./prompt.ts";

/**
 * A translate or eval job: one raw chapter. `route` is where it goes, in
 * order (`routeOf`), resolved when the step is built from the engines usable
 * then, so the worker sends it where the plan said (U69); `estimateUsd`
 * prices it on the route's first model. A
 * `local` job is a chapter whose notes block it: it is saved as blocked
 * without a call, so its route is empty, its `estimateUsd` is 0 and the
 * controller reserves nothing for it.
 */
export type ChapterJob = Job & { rawIndex: number; local: boolean; route: ModelChoice[] };

/**
 * A raw chapter in range as a run sees it once its restamps are made (with
 * `planOnly`, as they would be made). `row` is the latest row, which the
 * worker reads its route and retry note from; a restamped row carries the
 * step's generation. `released` is true when that row is released then.
 */
export type ProjectedRow = { row: SavedTranslation | null; released: boolean };

/** Options of one translate or eval invocation. */
export type TranslateStepOptions = {
	purpose: "translate" | "eval";
	/** Raw chapters to consider. Null: the default range for the purpose. */
	range: ChapterRange | null;
	/** At most this many jobs. Null: no limit. */
	limit: number | null;
	/** Also retranslate chapters whose current row is flagged. */
	retryFlagged: boolean;
	/**
	 * Only chapters whose current row is flagged are pending: untranslated
	 * chapters in the range stay out. Implies `retryFlagged`. The web UI's Redo
	 * uses it; the CLI's `--retry-flagged` does not.
	 */
	onlyFlagged?: boolean;
	/**
	 * Also send chapters whose current row is refused, but only to the primary or fallback
	 * engines not in its `refusedBy`, and only when one of them is usable. Translate only.
	 */
	retryRefused?: boolean;
	choice: ModelChoice;
	/** Count the stale rows a run would restamp without restamping them: `planTranslate`. */
	planOnly?: boolean;
};

/** True for a row with text: `done` or `flagged`. */
const withText = (
	row: Translation | null,
): row is Extract<Translation, { status: "done" | "flagged" }> =>
	row?.status === "done" || row?.status === "flagged";

// Rough token counts for the estimate (section 8). Only the order of magnitude matters.
const TOKENS_PER_SOURCE_CHAR = 1.2;
const ENGLISH_CHARS_PER_TOKEN = 3.5;
const OUTPUT_MARGIN = 1.3;
const TOKENS_PER_SUMMARY = 200;
const BODY_FIXED_TOKENS = 200;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/gu;

/** A rough token count for `text`: CJK characters and English words priced apart. */
export function estimateTokens(text: string): number {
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
 * Packages translate or eval for the run controller. It reads the clearance
 * generation first, and throws when human chapters are imported but not
 * aligned (reimport clears the alignment), or unless the learned bundle is
 * current at it (`staleLearned`). The prefix is built once.
 *
 * A `done` or `flagged` row that is not released is stale (ADR 0002). Before
 * listing jobs, each stale row in range whose notes are current has its
 * prompt built as the worker would build it now, without a retry note; when
 * that prompt hashes to the row's `promptHash`, the row is restamped for free
 * at the step's generation (`restamped`; with `planOnly` only counted). The
 * other stale rows are pending. `project` gives each chapter's row as it is
 * after the restamps, made or only counted, so a plan and a run read the
 * same rows: pending, route, retry note and the refusal prose a retry keeps.
 *
 * Pending chapters are in range and without a released row for the purpose
 * (with `retryFlagged`, flagged rows count as pending too; with
 * `onlyFlagged`, only flagged rows do). For eval, a row requested with a
 * different choice (engine, model, effort or thinking) also counts as
 * pending, so a second eval with another configuration translates the
 * holdout again. With `retryRefused`, a refused row is pending when its
 * route (`routeOf`: the usable engines that have not refused it) is not
 * empty; a blocked row never is. Jobs are the
 * pending chapters with current or blocking notes (a chapter whose notes
 * block it is a `local` job, saved as blocked without a call); pending
 * chapters whose notes are missing, or clean and stale, are left out and
 * listed in `needsPrepass`. `retranslated` lists the jobs that buy a stale row of a
 * clean chapter again. Every request and saved row carries the generation,
 * and the clearance gate stops the run once it moves. `attemptCostUsd` prices
 * one of the worker's attempts as its job is priced, on the attempt's model,
 * so the run controller reserves a fallback as itself (U66).
 */
export function translateStep(
	workspace: Workspace,
	engines: EngineProvider,
	runId: number,
	options: TranslateStepOptions,
): Step<ChapterJob> & {
	needsPrepass: number[];
	generation: number;
	restamped: number[];
	retranslated: number[];
	/** The chapter as the run sees it after its restamps. The plan reads the same projection. */
	project: (rawIndex: number) => ProjectedRow;
	attemptCostUsd: (request: EngineRequest) => number;
} {
	const { store, config } = workspace;
	const generation = store.clearance();
	// Without an alignment every human-covered chapter would look pending and be paid for.
	if (store.chapterCount("human") > 0 && store.getAlignment().length === 0) {
		throw new Error('The human chapters are not aligned. Run "tsuzuki align" first.');
	}
	const learned = currentLearned(workspace, generation);
	if (!learned) {
		if (workspace.loadLearned()) throw staleLearned(store);
		throw new Error('Nothing learned yet. Run "tsuzuki learn" first.');
	}
	const { lengthRatio } = learned;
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
	// Where a chapter goes, in order: the primary, then the fallback when it runs on another
	// engine, each only while its engine is usable, so the plan names what is called (U69). A
	// refused row being retried leaves out every engine that refused it.
	const fallbackChoice =
		config.fallback && config.fallback.engine !== choice.engine ? config.fallback : null;
	const usable = [choice, fallbackChoice].filter(
		(c): c is ModelChoice => c !== null && engines(c.engine).kind === "ready",
	);
	// A refused row this run may send on: under `retryRefused` to any usable engine that has not
	// refused it; otherwise only to the engines its own run confirmed and never asked, because a
	// stop or a failure came while the next one waited.
	const refusedBefore = (current: Translation | null) =>
		current?.status === "refused" && (options.retryRefused || current.unasked.length > 0)
			? current
			: null;
	const routeOf = (current: Translation | null) => {
		const refused = refusedBefore(current);
		if (refused === null) return usable;
		return usable.filter(
			(c) =>
				!refused.refusedBy.includes(c.engine) &&
				(options.retryRefused || refused.unasked.includes(c.engine)),
		);
	};
	const retryFlagged = options.retryFlagged || options.onlyFlagged === true;
	const notesOf = new Map(store.listNotes().map((n) => [n.rawIndex, n]));
	const latest = new Map(inRange.map((i) => [i, store.latestTranslation(i, purpose)]));
	const released = new Set(
		store
			.listTranslations(purpose)
			.filter((t) => t.released)
			.map((t) => t.rawIndex),
	);

	// The prompt the worker sends for `chapter`, and the hash a row saved from it records.
	const promptFor = (chapter: Chapter, retryFindings: QcFinding[]) => {
		const prompt = buildChapterPrompt({
			prefix,
			prefixHash,
			learned,
			config,
			chapter,
			...contextOf(workspace, chapter.index, generation),
			retryFindings,
		});
		return { prompt, hash: refusalKey(prompt) };
	};
	// Free restamps, before jobs are listed: a stale row whose prompt is unchanged. A restamp
	// refused because the counter moved leaves the row stale, and the gate stops the run.
	const restamped = inRange.filter((i) => {
		const row = latest.get(i) ?? null;
		if (!withText(row) || released.has(i) || row.promptHash === null) return false;
		const chapter = store.getChapter("raw", i);
		if (!chapter || !notesCurrent(notesOf.get(i) ?? null, generation)) return false;
		const { hash } = promptFor(chapter, []);
		if (row.promptHash !== hash) return false;
		return options.planOnly === true || store.restampTranslation(i, purpose, hash, generation);
	});
	for (const i of restamped) released.add(i);
	const project = (rawIndex: number): ProjectedRow => {
		const row = latest.get(rawIndex) ?? null;
		return {
			row: row && restamped.includes(rawIndex) ? { ...row, generation } : row,
			released: row !== null && released.has(rawIndex),
		};
	};
	const isStale = (i: number) => withText(latest.get(i) ?? null) && !released.has(i);

	const isPending = (i: number) => {
		const current = project(i).row;
		if (options.onlyFlagged === true) return current?.status === "flagged";
		return (
			current === null ||
			(retryFlagged && current.status === "flagged") ||
			(refusedBefore(current) !== null && routeOf(current).length > 0) ||
			isStale(i) ||
			(purpose === "eval" && !sameChoice(current.requested, choice))
		);
	};
	const pending = inRange.filter(isPending);
	const needsPrepass = pending.filter((i) => {
		const notes = notesOf.get(i) ?? null;
		return notes === null || (isClean(notes) && notes.generation !== generation);
	});
	const checked = pending.filter((i) => !needsPrepass.includes(i));
	const selected = options.limit === null ? checked : checked.slice(0, Math.max(0, options.limit));
	const retranslated = selected.filter((i) => isStale(i) && isClean(notesOf.get(i) ?? null));

	const priceOf = chapterCost(workspace, prefix, lengthRatio);
	const jobs = selected.map((rawIndex): ChapterJob => {
		const local = blockedReasonOf(notesOf.get(rawIndex) ?? null, rawIndex) !== null;
		const route = local ? [] : routeOf(project(rawIndex).row);
		const first = route[0];
		const estimateUsd = first ? priceOf(rawIndex, first.model) : 0;
		return { id: `raw:${rawIndex}`, label: `ch ${rawIndex}`, estimateUsd, rawIndex, local, route };
	});

	// A chapter attempt as its job is priced, on the attempt's model; any other request as a request.
	const attemptCostUsd = (request: EngineRequest) => {
		const [subject] = request.subjects;
		return request.purpose === purpose && subject
			? priceOf(subject.from, request.model)
			: requestCostUsd(request);
	};

	// Translates one chapter: blocked check, a call on each engine of its route in turn while
	// they refuse, QC, save. Each refusal is saved before the next engine is asked.
	const worker: Worker<ChapterJob> = async (job, signal) => {
		const chapter = store.getChapter("raw", job.rawIndex);
		if (!chapter) throw new Error(`Raw chapter ${job.rawIndex} is not in the database`);
		const base = {
			rawIndex: chapter.index,
			purpose,
			runId,
			requested: choice,
			createdAt: new Date().toISOString(),
			generation,
		};
		const results: EngineResult[] = [];
		// Results whose charge is in the ledger: each save books the ones after it.
		let booked = 0;
		const book = () => {
			const entries = results
				.slice(booked)
				.map((r) => ledgerEntry(r, { runId, purpose, rawIndex: chapter.index }));
			booked = results.length;
			return entries;
		};
		const save = (translation: Translation) => store.saveTranslation(translation, book());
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
			save({ ...totals, status: "blocked", reason });
			return {
				costUsd: totals.costUsd,
				costIsEstimate: totals.costIsEstimate,
				mark: "blocked" as const,
			};
		};

		// Never sent to any engine, primary or fallback (section 10).
		const blockedReason = blockedReasonOf(store.getNotes(chapter.index), chapter.index);
		if (blockedReason) return saveBlocked(blockedReason, null);

		const { row: current, released: currentReleased } = project(chapter.index);
		// A refusal this run saved already (the job runs again after a pause or a failed
		// fallback): the engines it names are not asked again (U68).
		const latestRow = store.latestTranslation(chapter.index, purpose);
		const savedRefusal =
			latestRow?.status === "refused" && latestRow.runId === runId ? latestRow : null;
		const { prompt, hash: promptHash } = promptFor(
			chapter,
			retryFindingsOf(current, retryFlagged, generation),
		);
		const expectedChars = [...stripRuby(chapter.text).trim()].length * lengthRatio;

		// A refusal that names minors is final: no fallback, and the chapter is saved as blocked.
		const minorsRefusal = (r: EngineResult) => {
			const refusal = refusalOf(r, expectedChars);
			return refusal !== null && MINORS_REFUSAL.test(r.kind === "ok" ? r.text : refusal);
		};

		// One call. Retries, the clearance check before each attempt and the flag a refusal naming
		// minors sets live in the gate; a refusal written as plain text is flagged here, the same way.
		const call = async (engineChoice: ModelChoice, engine: Engine) => {
			try {
				const request = requestFor(engineChoice, {
					purpose,
					prefix: prompt.prefix,
					body: prompt.body,
					json: null,
					maxOutputTokens: config.maxOutputTokens,
					cacheTtl: config.cacheTtl,
					generation,
					subjects: [{ from: chapter.index, to: chapter.index }],
				});
				const result = await engine.complete(request, signal);
				results.push(result);
				if (minorsRefusal(result)) recordMinorsRefusal(store, request, result);
				return result;
			} catch (error) {
				// Calls already answered were billed; keep them in the ledger even though nothing is saved.
				const unbooked = book();
				if (unbooked.length > 0) store.addLedger(unbooked);
				throw error;
			}
		};

		// Who refused the chapter so far, and what they said. A retried chapter keeps the engines
		// that refused it before, so none is asked twice. What they said may quote a chapter
		// blocked since, so it is kept only from a released row or from this run.
		const earlier = savedRefusal ?? refusedBefore(current);
		const refusal = {
			refusedBy: earlier?.refusedBy ?? [],
			details: earlier && (savedRefusal !== null || currentReleased) ? [earlier.detail] : [],
		};
		const route = job.route.filter((c) => !refusal.refusedBy.includes(c.engine));
		// Every engine refused it in this run already, and that is saved: nothing more to pay.
		if (route.length === 0 && savedRefusal) {
			return { costUsd: 0, costIsEstimate: false, mark: "refused" };
		}
		let result: EngineResult | null = null;
		for (const [i, next] of route.entries()) {
			result = await call(next, readyEngine(engines, next.engine));
			// `call` flagged the chapter, which raised the clearance generation, so nothing built
			// before this reaches another request until learn and prepass rebuild.
			if (minorsRefusal(result)) return saveBlocked("minors-in-sexual-content", result);
			const why = refusalOf(result, expectedChars);
			if (why === null) break;
			refusal.refusedBy = [...new Set([...refusal.refusedBy, result.engine])];
			refusal.details = [...refusal.details, `${result.engine} ${result.model}: ${why}`];
			// Saved, with its charge, before the next engine is asked, so a stop or a pause while
			// that attempt waits keeps the refusal and the run never pays for it again (U68).
			// Its `unasked` are the engines still to ask, so a plain rerun finishes the route.
			save({
				...totalsOf(result),
				status: "refused",
				refusedBy: refusal.refusedBy,
				unasked: route.slice(i + 1).map((c) => c.engine),
				detail: refusal.details.join("; "),
			});
		}
		if (!result) throw new Error(`Raw chapter ${chapter.index} has no engine left to try`);
		const totals = totalsOf(result);
		if (result.kind === "refusal" || refusalOf(result, expectedChars) !== null) {
			return { costUsd: totals.costUsd, costIsEstimate: totals.costIsEstimate, mark: "refused" };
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
		save({ ...totals, status, text, findings, prefixHash, promptHash });
		// The saved row is the result. A failed file write must not rerun the paid call;
		// export rewrites every chapter file from the saved text. A row saved after the
		// generation moved is not released, so its file is removed, not written.
		if (purpose === "translate") {
			await writeChapterOutput(workspace, chapter.index).catch(() => undefined);
		}
		return { costUsd: totals.costUsd, costIsEstimate: totals.costIsEstimate, mark: status };
	};

	return {
		jobs,
		worker,
		primeFirst: true,
		needsPrepass,
		generation,
		restamped,
		retranslated,
		project,
		attemptCostUsd,
	};
}

/**
 * What translating one raw chapter is expected to cost on `model`: `prefix`
 * read from the cache, the chapter and its context as fresh input, and a
 * reply at `lengthRatio` with a margin. Translate's jobs and learn's plan of
 * what a holdout change sets aside both price with it.
 */
export function chapterCost(
	workspace: Workspace,
	prefix: string,
	lengthRatio: number,
): (rawIndex: number, model: ModelId) => number {
	const { store, config } = workspace;
	const prefixTokens = estimateTokens(prefix);
	const bodyOverhead =
		config.context.tailChars * TOKENS_PER_SOURCE_CHAR +
		config.context.summaries * TOKENS_PER_SUMMARY +
		BODY_FIXED_TOKENS;
	const charsOf = new Map(store.listChapters("raw").map((c) => [c.index, c.charCount]));
	return (rawIndex, model) => {
		const chars = charsOf.get(rawIndex) ?? 0;
		return costUsd(model, {
			...ZERO_USAGE,
			cacheRead: prefixTokens,
			inputUncached: Math.ceil(chars * TOKENS_PER_SOURCE_CHAR + bodyOverhead),
			output: Math.ceil((OUTPUT_MARGIN * chars * lengthRatio) / ENGLISH_CHARS_PER_TOKEN),
		});
	};
}

/**
 * The findings of `row` to repeat in the `--retry-flagged` note: those of a
 * flagged row built at `generation`, else none. The findings quote that
 * attempt's output (untranslated runs, glossary renderings), and the output
 * may echo anything its prompt carried, so they are sent only while all of it
 * may be. Used by the worker and by the dry run.
 */
export function retryFindingsOf(
	row: Translation | null,
	retryFlagged: boolean,
	generation: number,
): QcFinding[] {
	return retryFlagged && row?.status === "flagged" && row.generation === generation
		? row.findings
		: [];
}

/**
 * Context for a chapter's prompt: the previous raw chapter (for its tail) and
 * the previous chapters' notes (for summaries). Leaves out the tail of a
 * chapter without clean notes (unchecked, check refused, or flagged for
 * minors by the prepass or a provider's refusal), and every summary whose
 * notes are not current at `generation` (`notesCurrent`).
 */
export function contextOf(
	workspace: Workspace,
	rawIndex: number,
	generation: number,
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
						.filter((notes) => notesCurrent(notes, generation))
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
