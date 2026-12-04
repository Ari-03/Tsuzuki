// Contract for per-novel state: the SQLite store and the workspace folder
// around it. Contract file: only the architect changes it. `src/store/`
// implements it; everything else programs against these interfaces.

import type {
	AlignmentGroup,
	Chapter,
	ChapterInfo,
	ChapterNotes,
	ChapterRange,
	EngineId,
	Learned,
	LedgerEntry,
	NovelConfig,
	Purpose,
	SavedLearned,
	Side,
	Translation,
} from "./types.ts";

/** A stored translation without its text, for listings. */
export type TranslationInfo = Pick<
	Translation,
	| "rawIndex"
	| "purpose"
	| "status"
	| "engine"
	| "model"
	| "costUsd"
	| "costIsEstimate"
	| "createdAt"
> & {
	/** Row id. Names this exact row in an EPUB manifest. */
	id: number;
	/** True when its text may be shown: built at the current generation, chapter not blocked. */
	released: boolean;
	/** Engines that refused a `refused` row; empty for every other status. Ids only, never their words. */
	refusedBy: EngineId[];
};

/** A stored translation with its row id. */
export type SavedTranslation = Translation & { id: number };

/** Recorded spend for one purpose, engine and model. */
export type SpendRow = {
	purpose: Purpose;
	engine: EngineId;
	model: string;
	calls: number;
	costUsd: number;
	/** True when any call in the row was priced by estimate. */
	hasEstimate: boolean;
};

/** A run as recorded in the `runs` table. */
export type RunRecord = {
	id: number;
	command: string;
	startedAt: string;
	endedAt: string | null;
	/** Final RunState kind, or null while running or after a crash. */
	outcome: string | null;
};

/**
 * What a file Tsuzuki wrote in the novel folder is: a chapter file
 * (`out/chapters/NNNN.md`), an EPUB, an eval run's record
 * (`eval/report-<run>.json`), its markdown copy (`eval/report-<run>.md`) or a
 * side-by-side file (`eval/<run>/NNNN.md`), a file uploaded from the import
 * page (`imports/<side>/<name>`, the owner's source, which withdrawal keeps),
 * or a staging name a writer renames into place (left behind only by a crash).
 */
export type ManagedKind =
	| "upload"
	| "chapter"
	| "epub"
	| "eval-record"
	| "eval-report"
	| "eval-side"
	| "staging";

/**
 * A file Tsuzuki wrote (`managed_files`). `path` is relative to the novel
 * folder. `sha256` is the hash of the bytes Tsuzuki published there, recorded
 * after the rename; it is null for a staging file (recorded by its random
 * name before the write) and for a record from before schema 7, which proves
 * nothing. `runId` is the eval run an eval file belongs to; `rawIndex` is a
 * chapter file's raw chapter, or the first raw chapter of a side file's group.
 * Cleanup deletes only these, and only while the file still matches.
 */
export type ManagedFile = {
	path: string;
	kind: ManagedKind;
	runId: number | null;
	rawIndex: number | null;
	sha256: string | null;
};

/**
 * The SQLite database of one novel. Calls are synchronous (bun:sqlite) and
 * each write is one transaction, so a crash never leaves a half-saved chapter.
 */
export interface Store {
	close(): void;

	/**
	 * Replaces every chapter on one side. Used by import. A chapter whose hash or
	 * title changed or that is gone invalidates the alignment and (raw) its notes
	 * and current translations, and raises the clearance generation; the ledger
	 * is kept. Chapters that are only appended change nothing. A raw text whose
	 * notes were flagged or refused gets those notes back whenever it returns.
	 */
	replaceChapters(side: Side, chapters: Chapter[]): void;
	chapterCount(side: Side): number;
	/** Any stored chapter, for building prompts. Text that is shown or exported comes from `releasedChapter`. */
	getChapter(side: Side, index: number): Chapter | null;
	/**
	 * A chapter whose title and text may be shown (ADR 0002). Raw: unless its
	 * notes block it. Human: only inside an aligned pair whose raw chapters all
	 * have clean notes (H7).
	 */
	releasedChapter(side: Side, index: number): Chapter | null;
	listChapters(side: Side, range?: ChapterRange): ChapterInfo[];

	/**
	 * Replaces the whole alignment. Groups are stored in reading order. Raises the
	 * clearance generation when any group's ranges differ from the stored ones
	 * (confidence and method do not count).
	 */
	saveAlignment(groups: AlignmentGroup[]): void;
	getAlignment(): AlignmentGroup[];

	/**
	 * Saves a chapter's notes. Notes that are not clean (flagged or check
	 * refused) record the chapter's text hash as blocked and flag every other
	 * raw chapter with the same text, in the same transaction; clean notes for
	 * a text once blocked are saved with that text's flags instead. Raises the
	 * clearance generation when any chapter's clean notes became not clean.
	 * Throws when clean notes would replace notes that are not: only a reimport
	 * with text never flagged clears a flag.
	 */
	saveNotes(notes: ChapterNotes): void;
	/**
	 * Records a refusal naming minors, in one transaction: flags every raw
	 * chapter of `subjects` for minors (creating notes where there are none),
	 * with the same text-hash spreading as `saveNotes`, records `refusalKey`
	 * (the prompt's hash, `refusalKey` in engines/call.ts) as refused, and
	 * raises the generation once when any chapter lost clean notes; flagging
	 * only unchecked or already blocked chapters raises nothing. Called through
	 * `recordMinorsRefusal` (engines/gate.ts).
	 */
	blockForMinors(subjects: ChapterRange[], refusalKey: string, model: string): void;
	/** True when a prompt with this `refusalKey` was refused for naming minors. */
	isRefusedPrompt(refusalKey: string): boolean;
	getNotes(rawIndex: number): ChapterNotes | null;
	listNotes(range?: ChapterRange): ChapterNotes[];

	/**
	 * Saves a chapter's outcome and its ledger entries in one transaction. The
	 * new row becomes current for its (rawIndex, purpose); older rows are kept.
	 */
	saveTranslation(translation: Translation, ledger: LedgerEntry[]): void;
	/** The latest row, stale or not. Bookkeeping only; its text is never shown, exported or scored. */
	latestTranslation(rawIndex: number, purpose: Translation["purpose"]): SavedTranslation | null;
	/** The latest row when it is released, else null. The only read of translation text. */
	releasedTranslation(rawIndex: number, purpose: Translation["purpose"]): SavedTranslation | null;
	/** The latest row without its text. */
	translationInfo(rawIndex: number, purpose: Translation["purpose"]): TranslationInfo | null;
	/** The latest row of every chapter for `purpose`, without text, in chapter order. */
	listTranslations(purpose: Translation["purpose"]): TranslationInfo[];
	/**
	 * Raises a stale `done` or `flagged` row to `generation` when `promptHash`
	 * is the row's and the counter still equals `generation` (the generation
	 * the caller built the comparison prompt at). True when it did; false when
	 * the counter moved meanwhile. A row of a blocked chapter is never raised.
	 */
	restampTranslation(
		rawIndex: number,
		purpose: Translation["purpose"],
		promptHash: string,
		generation: number,
	): boolean;
	/**
	 * Runs `read` inside one SQLite read transaction, so every read in it sees
	 * one consistent state of the database. Writes from other connections that
	 * commit meanwhile are not seen. Returns what `read` returns.
	 */
	snapshot<T>(read: () => T): T;

	/** Records calls that belong to no translation (align, learn, prepass, judge). */
	addLedger(entries: LedgerEntry[]): void;
	/** Total recorded spend for the novel. */
	totalSpendUsd(): number;
	spendByPurpose(): SpendRow[];

	startRun(command: string): number;
	endRun(runId: number, outcome: string): void;
	listRuns(): RunRecord[];

	/** The clearance generation (ADR 0001). Raised only by the store's own writes. */
	clearance(): number;
	/** Why it was last raised, as a clause for messages. Null before the first raise. */
	clearanceReason(): string | null;
	/** The highest run id when the generation was last raised (0 when no run existed). Null before the first raise. */
	clearanceRaisedAfterRun(): number | null;
	/** Records the first holdout raw chapter. Raises the generation when it replaces a different saved value. */
	setHoldout(rawFrom: number): void;

	/** Records a file Tsuzuki writes (`ManagedFile`); replaces the record of the same path. */
	recordFile(file: ManagedFile): void;
	/** Every recorded file, by path. */
	managedFiles(): ManagedFile[];
	/** Drops the record of `path`, once the file is gone or is no longer Tsuzuki's. */
	forgetFile(path: string): void;

	getMeta(key: string): string | null;
	/**
	 * Throws for `clearance_generation`, `clearance_reason`, `clearance_raised_run`
	 * and `holdout_raw_from`, which only the store writes.
	 */
	setMeta(key: string, value: string): void;
}

/** Absolute paths inside a novel folder. */
export type WorkspacePaths = {
	root: string;
	config: string;
	database: string;
	learnedDir: string;
	glossary: string;
	styleGuide: string;
	examples: string;
	voices: string;
	/** Numbers measured by learn, e.g. the length ratio. */
	learnedStats: string;
	chaptersDir: string;
	epub: string;
	evalDir: string;
};

/** A novel folder: its config, its database and its human-editable files. */
export interface Workspace {
	readonly paths: WorkspacePaths;
	readonly config: NovelConfig;
	readonly store: Store;
	/** Validates and rewrites `tsuzuki.json`. */
	saveConfig(config: NovelConfig): void;
	/**
	 * Reads `learned/` with its stamp, every file through `readInside`. Null
	 * until learn has run. The stamp is read before and after the files; the
	 * generation is null unless both reads agree. Throws a plain sentence for a
	 * learned file that is a link leading out of the novel folder.
	 */
	loadLearned(): SavedLearned | null;
	/**
	 * Clears the stamp, writes the files for the keys given, then stamps the
	 * bundle with `generation` and a new nonce.
	 */
	saveLearned(learned: Partial<Learned>, generation: number): void;
	close(): void;
}
