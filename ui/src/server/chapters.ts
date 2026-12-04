// Read models for the chapter table and the reader. Plain functions of an open
// workspace: they read the store and never write, so the CLI can run alongside.
// Each view is read inside one `store.snapshot`, so a terminal command that
// blocks or reimports a chapter between two of its reads cannot pair one
// state with another's title (U45). Text and titles reach a view only through
// the store's release reads (ADR 0002): a
// chapter whose content check is not clean is `blocked` and its view carries
// no chapter text at all, and a translation built before the clearance last
// changed is `stale` and shows no machine text.

import {
	describeFinding,
	HOLDOUT_META_KEY,
	holdoutRawIndexes,
	rangeOf,
	releasedEvalRun,
	translateStart,
} from "../../../src/app/index.ts";
import type { TranslationInfo, Workspace } from "../../../src/core/store.ts";
import {
	type AlignmentGroup,
	type ChapterNotes,
	type EngineId,
	isClean,
	type QcFinding,
	type Translation,
	type TranslationStatus,
} from "../../../src/core/types.ts";

/**
 * Where a raw chapter stands: covered by the fan translation, a translate
 * outcome, not yet sent, or `stale`: its row has text saved before the clearance
 * last changed, so nothing of it is shown until translate runs again.
 */
export type ChapterState = TranslationStatus | "fan" | "pending" | "stale";

/** Which stored translation the reader shows in its machine column. */
export type ReaderPurpose = Extract<Translation["purpose"], "translate" | "eval">;

/** Why a chapter is never sent, as the store and the translate step name it. */
export type BlockedReason = Extract<Translation, { status: "blocked" }>["reason"];

/** One line of the chapter table. */
export type ChapterRow = {
	index: number;
	/** Empty for a blocked chapter: none of its text reaches the browser, not even the title. */
	title: string;
	chars: number;
	state: ChapterState;
	/** A chapter translate could still send whose notes are missing or stale: the prepass must run first. */
	needsNotes: boolean;
	/** Part of the eval holdout. */
	holdout: boolean;
	/** From the latest translate row, stale or not; null without one. */
	costUsd: number | null;
	/** True when part of `costUsd` was priced by estimate, so it shows with "~". */
	costIsEstimate: boolean;
	model: string | null;
	/** Findings that flagged the chapter (warnings are not counted). */
	problems: number;
};

/** The machine translation of a `done` or `flagged` chapter, with its findings in words. */
export type MachineSide = {
	text: string;
	engine: EngineId;
	model: string;
	costUsd: number;
	costIsEstimate: boolean;
	/** Findings that flagged the chapter. */
	problems: string[];
	/** Findings QC only reported. */
	warnings: string[];
};

/** Fields every reader view has. None of them is chapter text. */
type ViewBase = {
	index: number;
	previous: number | null;
	next: number | null;
	purpose: ReaderPurpose;
	/** The eval run whose saved translation the machine column shows; null for the current row. */
	runId: number | null;
	lang: Workspace["config"]["book"]["sourceLang"];
	holdout: boolean;
};

/**
 * Why the fan translation of a chapter's aligned pair is not shown: another
 * raw chapter of the pair is `blocked` (the fan text renders it too), or a raw
 * chapter of the pair has no content check yet (`unchecked`), so nothing has
 * cleared the fan text (H7).
 */
export type FanWithheld = "blocked" | "unchecked";

/** Raw text, the fan translation of its aligned pair, and the machine row for the purpose. */
type ReadableView = ViewBase & {
	raw: { title: string; text: string };
	/** The fan-translated chapters of the aligned pair; empty outside a pair, and when `fanWithheld`. */
	fan: { index: number; title: string; text: string }[];
	/** Why the pair's fan translation is withheld, or null when it is shown (or there is no pair). */
	fanWithheld: FanWithheld | null;
	/** Number of fan-translated chapters, so the reader can say where they stop. */
	fanChapters: number;
};

/**
 * What the reader shows for one raw chapter. A `blocked` view has only the
 * index, the neighbours and the reason: no title and no text on any side.
 */
export type ChapterView =
	| (ViewBase & { state: "blocked"; reason: BlockedReason })
	| (ReadableView & { state: "fan" | "pending" | "stale"; machine: null })
	| (ReadableView & { state: "done" | "flagged"; machine: MachineSide })
	| (ReadableView & {
			state: "refused";
			machine: null;
			refusedBy: EngineId[];
			/** What the provider said; empty for a row saved before the clearance changed. */
			detail: string;
			/** Configured translate engines (primary, then fallback) that have not refused it. */
			untried: EngineId[];
	  });

/** Why `notes` block a chapter, or null when they are clean or missing. */
function blockedBy(notes: ChapterNotes | null): BlockedReason | null {
	if (notes === null || isClean(notes)) return null;
	return notes.contentFlags.minorsInSexualContent
		? "minors-in-sexual-content"
		: "content-check-refused";
}

/**
 * Why alignment group `group`'s fan translation may not be shown, or null when
 * it may: a raw chapter of the pair is blocked, or one of its fan chapters is
 * not released (a raw chapter of the pair has no content check yet).
 */
function fanWithheldOf(workspace: Workspace, group: AlignmentGroup): FanWithheld | null {
	const { store } = workspace;
	const { raw, human } = group;
	if (raw === null || human === null) return null;
	if (rangeOf(raw.from, raw.to).some((i) => blockedBy(store.getNotes(i)) !== null)) {
		return "blocked";
	}
	const released = rangeOf(human.from, human.to).every(
		(i) => store.releasedChapter("human", i) !== null,
	);
	return released ? null : "unchecked";
}

/** Raw chapters of the eval holdout; empty until learn has recorded one. */
function holdoutSet(workspace: Workspace): Set<number> {
	const { store } = workspace;
	return new Set(store.getMeta(HOLDOUT_META_KEY) === null ? [] : holdoutRawIndexes(store));
}

/**
 * The state of raw chapter `index`. Notes that are not clean win over
 * everything, so a chapter shows as blocked as soon as its check says so. Then
 * the latest row for the purpose: `stale` when it has text that is not
 * released, its own status otherwise (a refused row stays refused after a
 * raise, since only `--retry-refused` sends it again); then the fan
 * translation, then pending. The split `tsuzuki status` counts by.
 */
function stateOf(
	index: number,
	start: number,
	notes: ChapterNotes | null,
	row: TranslationInfo | null,
): ChapterState {
	if (blockedBy(notes) !== null) return "blocked";
	const withText = row?.status === "done" || row?.status === "flagged";
	if (row !== null) return withText && !row.released ? "stale" : row.status;
	return index < start ? "fan" : "pending";
}

const flagFindings = (findings: QcFinding[]) => findings.filter((f) => f.severity === "flag");

/**
 * Every raw chapter in order, with its state, cost, model and problem count.
 * Titles come from `releasedChapter`, so a blocked chapter's is never read.
 */
export function chapterRows(workspace: Workspace): ChapterRow[] {
	const { store } = workspace;
	return store.snapshot(() => {
		const generation = store.clearance();
		const start = translateStart(store.getAlignment());
		const holdout = holdoutSet(workspace);
		const notesOf = new Map(store.listNotes().map((n) => [n.rawIndex, n]));
		const rowOf = new Map(store.listTranslations("translate").map((t) => [t.rawIndex, t]));

		return store.listChapters("raw").map((chapter): ChapterRow => {
			const notes = notesOf.get(chapter.index) ?? null;
			const row = rowOf.get(chapter.index) ?? null;
			const state = stateOf(chapter.index, start, notes, row);
			const sendable =
				state === "pending" || state === "stale" || state === "flagged" || state === "refused";
			// Only flagged rows have flag findings, so only they are read in full.
			const current =
				state === "flagged" ? store.releasedTranslation(chapter.index, "translate") : null;
			const released = state === "blocked" ? null : store.releasedChapter("raw", chapter.index);
			return {
				index: chapter.index,
				title: released?.title ?? "",
				chars: chapter.charCount,
				state,
				needsNotes: sendable && (notes === null || notes.generation !== generation),
				holdout: holdout.has(chapter.index),
				costUsd: row?.costUsd ?? null,
				costIsEstimate: row?.costIsEstimate ?? false,
				model: row?.model ?? null,
				problems: current?.status === "flagged" ? flagFindings(current.findings).length : 0,
			};
		});
	});
}

/**
 * The reader's data for raw chapter `index`, with the machine column taken
 * from the released row for `purpose`, or with `runId`, from that eval run's
 * published record (`releasedEvalRun`). The block check comes first either
 * way; a run whose record is not current is refused, since what it saved may
 * come from data that lost clearance since. Throws a plain sentence for an
 * index that is not a raw chapter, for a run without a record, for such a
 * run, and for a record that is a link leading out of the novel folder.
 */
export function chapterView(
	workspace: Workspace,
	index: number,
	purpose: ReaderPurpose,
	runId: number | null = null,
): ChapterView {
	return workspace.store.snapshot(() => readerView(workspace, index, purpose, runId));
}

// `chapterView`'s body, run inside its snapshot.
function readerView(
	workspace: Workspace,
	index: number,
	purpose: ReaderPurpose,
	runId: number | null,
): ChapterView {
	const { store, config } = workspace;
	const rawCount = store.chapterCount("raw");
	if (!Number.isInteger(index) || index < 1 || index > rawCount) {
		throw new Error(
			rawCount === 0
				? "This novel has no raw chapters yet. Import the raw novel first."
				: `There is no raw chapter ${index}. This novel has raw chapters 1 to ${rawCount}.`,
		);
	}
	const base: ViewBase = {
		index,
		previous: index > 1 ? index - 1 : null,
		next: index < rawCount ? index + 1 : null,
		purpose,
		runId: purpose === "eval" ? runId : null,
		lang: config.book.sourceLang,
		holdout: holdoutSet(workspace).has(index),
	};

	// Notes that are not clean block the chapter; then no text is read at all.
	const reason = blockedBy(store.getNotes(index));
	if (reason !== null) return { ...base, state: "blocked", reason };

	const raw = store.releasedChapter("raw", index);
	if (raw === null) throw new Error(`Raw chapter ${index} is missing from the database.`);
	const alignment = store.getAlignment();
	const group = alignment.find((g) => g.raw && g.raw.from <= index && index <= g.raw.to);
	const fanWithheld = group ? fanWithheldOf(workspace, group) : null;
	const human = fanWithheld === null ? group?.human : null;
	const fan = (human ? rangeOf(human.from, human.to) : []).flatMap((i) => {
		const chapter = store.releasedChapter("human", i);
		return chapter ? [{ index: i, title: chapter.title, text: chapter.text }] : [];
	});
	const readable: ReadableView = {
		...base,
		raw: { title: raw.title, text: raw.text },
		fan,
		fanWithheld,
		fanChapters: store.chapterCount("human"),
	};

	if (base.runId !== null) return savedEvalView(workspace, readable, base.runId);
	// The same route `translate --retry-refused` takes: the primary, then a fallback on another engine.
	const untriedBy = (refusedBy: EngineId[]) =>
		[...new Set([config.translate.engine, config.fallback?.engine ?? null])].filter(
			(id): id is EngineId => id !== null && !refusedBy.includes(id),
		);
	const row = store.releasedTranslation(index, purpose);
	if (row === null) {
		// A row that is not released was saved before the clearance changed: nothing of it is
		// shown. A refused one is still refused (translate does not send it again on its own),
		// so it says who refused, without the provider's words.
		const info = store.translationInfo(index, purpose);
		if (info?.status === "refused") {
			const { refusedBy } = info;
			return {
				...readable,
				state: "refused",
				machine: null,
				refusedBy,
				detail: "",
				untried: untriedBy(refusedBy),
			};
		}
		const state = info ? "stale" : index < translateStart(alignment) ? "fan" : "pending";
		return { ...readable, state, machine: null };
	}
	switch (row.status) {
		case "done":
		case "flagged":
			return {
				...readable,
				state: row.status,
				machine: {
					text: row.text,
					engine: row.engine,
					model: row.model,
					costUsd: row.costUsd,
					costIsEstimate: row.costIsEstimate,
					problems: flagFindings(row.findings).map(describeFinding),
					warnings: row.findings.filter((f) => f.severity === "warn").map(describeFinding),
				},
			};
		case "refused":
			return {
				...readable,
				state: "refused",
				machine: null,
				refusedBy: row.refusedBy,
				detail: row.detail,
				untried: untriedBy(row.refusedBy),
			};
		case "blocked":
			// Handled above; kept so the switch covers every status.
			return { ...base, state: "blocked", reason: row.reason };
	}
}

// The reader's machine column from eval run `runId`'s record. The caller has made sure the chapter is not blocked.
function savedEvalView(workspace: Workspace, readable: ReadableView, runId: number): ChapterView {
	const { store } = workspace;
	const released = releasedEvalRun(workspace, runId);
	if (released === null) throw new Error(`There is no eval report for run ${runId}.`);
	if (!released.current) {
		throw new Error(
			`The eval of run ${runId} was made before the clearance changed, so its translations are not shown. Run the eval again to read them.`,
		);
	}
	const chapter = released.report.chapters.find((c) => c.rawIndex === readable.index);
	if (
		!chapter ||
		chapter.text === null ||
		(chapter.status !== "done" && chapter.status !== "flagged")
	) {
		const state = readable.index < translateStart(store.getAlignment()) ? "fan" : "pending";
		return { ...readable, state, machine: null };
	}
	const { text, engine, model, costUsd, costIsEstimate, problems, warnings } = chapter;
	return {
		...readable,
		state: chapter.status,
		machine: { text, engine, model, costUsd, costIsEstimate, problems, warnings },
	};
}
