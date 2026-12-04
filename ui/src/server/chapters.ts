// Read models for the chapter table and the reader. Plain functions of an open
// workspace: they read the store and never write, so the CLI can run alongside.
// The hard rule lives here too: a chapter whose content check is not clean is
// `blocked`, and its view carries no chapter text at all.

import {
	describeFinding,
	HOLDOUT_META_KEY,
	holdoutRawIndexes,
	rangeOf,
	translateStart,
} from "../../../src/app/index.ts";
import type { Workspace } from "../../../src/core/store.ts";
import {
	type ChapterNotes,
	type EngineId,
	isClean,
	type QcFinding,
	type Translation,
	type TranslationStatus,
} from "../../../src/core/types.ts";
import { evalStamp } from "./library.ts";

/** Where a raw chapter stands: covered by the fan translation, a translate outcome, or not yet sent. */
export type ChapterState = TranslationStatus | "fan" | "pending";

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
	/** From the current translate row; null without one. */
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

/** Raw text, the fan translation of its aligned pair, and the machine row for the purpose. */
type ReadableView = ViewBase & {
	raw: { title: string; text: string };
	/** The fan-translated chapters of the aligned pair; empty outside a pair, and when `fanWithheld`. */
	fan: { index: number; title: string; text: string }[];
	/**
	 * True when another raw chapter of the aligned pair is blocked: the pair's
	 * fan translation renders that chapter too, so none of it is shown.
	 */
	fanWithheld: boolean;
	/** Number of fan-translated chapters, so the reader can say where they stop. */
	fanChapters: number;
};

/**
 * What the reader shows for one raw chapter. A `blocked` view has only the
 * index, the neighbours and the reason: no title and no text on any side.
 */
export type ChapterView =
	| (ViewBase & { state: "blocked"; reason: BlockedReason })
	| (ReadableView & { state: "fan" | "pending"; machine: null })
	| (ReadableView & { state: "done" | "flagged"; machine: MachineSide })
	| (ReadableView & {
			state: "refused";
			machine: null;
			refusedBy: EngineId[];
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

/** Why raw chapter `index` is blocked, by its notes or its translate row, or null when it is not. */
function blockedAt(workspace: Workspace, index: number): BlockedReason | null {
	const { store } = workspace;
	const translated = store.releasedTranslation(index, "translate");
	return (
		blockedBy(store.getNotes(index)) ??
		(translated?.status === "blocked" ? translated.reason : null)
	);
}

/** Raw chapters of the eval holdout; empty until learn has recorded one. */
function holdoutSet(workspace: Workspace): Set<number> {
	const { store } = workspace;
	return new Set(store.getMeta(HOLDOUT_META_KEY) === null ? [] : holdoutRawIndexes(store));
}

/**
 * The state of raw chapter `index`. Notes that are not clean win over
 * everything, so a chapter shows as blocked as soon as its check says so. Then
 * a stored row for the purpose, then the fan translation, then pending; the
 * same split `tsuzuki status` counts by.
 */
function stateOf(
	index: number,
	start: number,
	notes: ChapterNotes | null,
	status: TranslationStatus | null,
): ChapterState {
	if (blockedBy(notes) !== null) return "blocked";
	if (status !== null) return status;
	return index < start ? "fan" : "pending";
}

const flagFindings = (findings: QcFinding[]) => findings.filter((f) => f.severity === "flag");

/** Every raw chapter in order, with its state, cost, model and problem count. */
export function chapterRows(workspace: Workspace): ChapterRow[] {
	const { store } = workspace;
	const generation = store.clearance();
	const start = translateStart(store.getAlignment());
	const holdout = holdoutSet(workspace);
	const notesOf = new Map(store.listNotes().map((n) => [n.rawIndex, n]));
	const rowOf = new Map(store.listTranslations("translate").map((t) => [t.rawIndex, t]));

	return store.listChapters("raw").map((chapter): ChapterRow => {
		const notes = notesOf.get(chapter.index) ?? null;
		const row = rowOf.get(chapter.index) ?? null;
		const state = stateOf(chapter.index, start, notes, row?.status ?? null);
		const sendable = state === "pending" || state === "flagged" || state === "refused";
		// Only flagged rows have flag findings, so only they are read in full.
		const current =
			state === "flagged" ? store.releasedTranslation(chapter.index, "translate") : null;
		return {
			index: chapter.index,
			title: state === "blocked" ? "" : chapter.title,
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
}

/**
 * The reader's data for raw chapter `index`, with the machine column taken
 * from the current row for `purpose`, or with `runId`, from that eval run's
 * saved translation (eval-stamp.ts). The block check comes first either way;
 * a run whose stamp is not current is refused, since what it saved may come
 * from data that lost clearance since. Throws a plain sentence for an index
 * that is not a raw chapter and for such a run.
 */
export function chapterView(
	workspace: Workspace,
	index: number,
	purpose: ReaderPurpose,
	runId: number | null = null,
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

	const row = store.releasedTranslation(index, purpose);
	// Notes or any stored row may block the chapter; then no text is read at all.
	const reason = blockedAt(workspace, index) ?? (row?.status === "blocked" ? row.reason : null);
	if (reason !== null) return { ...base, state: "blocked", reason };

	const raw = store.releasedChapter("raw", index);
	if (raw === null) throw new Error(`Raw chapter ${index} is missing from the database.`);
	const alignment = store.getAlignment();
	const group = alignment.find((g) => g.raw && g.raw.from <= index && index <= g.raw.to);
	const pair = group?.raw ?? null;
	const fanWithheld =
		pair !== null && rangeOf(pair.from, pair.to).some((i) => blockedAt(workspace, i) !== null);
	const human = fanWithheld ? null : group?.human;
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
	if (row === null) {
		const state = index < translateStart(alignment) ? "fan" : "pending";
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
		case "refused": {
			// The same route `translate --retry-refused` takes: the primary, then a fallback on another engine.
			const route = [config.translate.engine, config.fallback?.engine ?? null];
			const untried = [...new Set(route)].filter(
				(id): id is EngineId => id !== null && !row.refusedBy.includes(id),
			);
			return {
				...readable,
				state: "refused",
				machine: null,
				refusedBy: row.refusedBy,
				detail: row.detail,
				untried,
			};
		}
		case "blocked":
			// Handled above; kept so the switch covers every status.
			return { ...base, state: "blocked", reason: row.reason };
	}
}

// The reader's machine column from eval run `runId`'s stamp. The caller has made sure the chapter is not blocked.
function savedEvalView(workspace: Workspace, readable: ReadableView, runId: number): ChapterView {
	const { store } = workspace;
	// A stamp that is a link out of the novel reads as missing, so it is refused like a stale one.
	const saved = evalStamp(workspace, runId);
	if (saved === null || saved.generation !== store.clearance()) {
		throw new Error(
			`The eval of run ${runId} was made before the clearance changed, so its translations are not shown. Run the eval again to read them.`,
		);
	}
	const chapter = saved.chapters.find((c) => c.rawIndex === readable.index);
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
