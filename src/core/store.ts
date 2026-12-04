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
	Side,
	Translation,
} from "./types.ts";

/** A stored translation without its text, for listings. */
export type TranslationInfo = Pick<
	Translation,
	"rawIndex" | "purpose" | "status" | "engine" | "model" | "costUsd" | "createdAt"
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
	 * Replaces every chapter on one side. Used by import. A chapter whose hash
	 * changed or that is gone invalidates the alignment, learned terms, and (raw)
	 * its notes and current translations; the ledger is kept. A changed or
	 * removed human chapter also clears meta `holdout_raw_from`, so the next
	 * learn rebuilds the glossary's human entries.
	 */
	replaceChapters(side: Side, chapters: Chapter[]): void;
	chapterCount(side: Side): number;
	getChapter(side: Side, index: number): Chapter | null;
	listChapters(side: Side, range?: ChapterRange): ChapterInfo[];

	/** Replaces the whole alignment. Groups are stored in reading order. */
	saveAlignment(groups: AlignmentGroup[]): void;
	getAlignment(): AlignmentGroup[];

	saveNotes(notes: ChapterNotes): void;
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

	getMeta(key: string): string | null;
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
	/** The aligned groups the style guide was written from (`Learned.styleBasis`). */
	styleBasis: string;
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
	/** Reads `learned/`. Null until `learn` has run. */
	loadLearned(): Learned | null;
	/** Writes the files given in `learned` atomically; files for absent keys are left alone. */
	saveLearned(learned: Partial<Learned>): void;
	close(): void;
}
