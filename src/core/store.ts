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
>;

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
	getChapter(side: Side, index: number): Chapter | null;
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
	currentTranslation(rawIndex: number, purpose: Translation["purpose"]): Translation | null;
	listTranslations(purpose: Translation["purpose"]): TranslationInfo[];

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
	/** Records the first holdout raw chapter. Raises the generation when it replaces a different saved value. */
	setHoldout(rawFrom: number): void;

	getMeta(key: string): string | null;
	/** Throws for `clearance_generation`, `clearance_reason` and `holdout_raw_from`, which only the store writes. */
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
	/** Reads `learned/` with its stamp. Null until learn has run. */
	loadLearned(): SavedLearned | null;
	/** Clears the stamp, writes the files for the keys given, then stamps the bundle with `generation`. */
	saveLearned(learned: Partial<Learned>, generation: number): void;
	close(): void;
}
