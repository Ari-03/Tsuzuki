// Shared domain types. This file is a contract: builders read it, only the
// architect changes it. See docs/ARCHITECTURE.md for how the pieces fit.

import type { ModelId } from "./pricing.ts";

/** Source languages Tsuzuki translates from. The target is always English. */
export type SourceLang = "zh" | "ko" | "ja";

/** Which text a chapter belongs to: the raw novel or the human fan translation. */
export type Side = "raw" | "human";

/** Engines the pipeline can run on. `claude-plan` is reserved for v1.1. */
export type EngineId = "claude-api" | "openai-api" | "claude-plan";

/** Reasoning effort, shared by both providers. */
export type Effort = "low" | "medium" | "high" | "xhigh" | "max";

/** What an engine call was for. Spend is reported per purpose. */
export type Purpose = "align" | "learn" | "prepass" | "translate" | "eval" | "eval-judge";

/** Book metadata kept in the workspace config. */
export type Book = {
	title: string;
	author: string | null;
	sourceLang: SourceLang;
};

/**
 * One chapter as plain text. Paragraphs are separated by one blank line.
 * Japanese ruby is kept inline as `base[reading]`. `index` is the 1-based
 * position on its side, in reading order.
 */
export type Chapter = {
	side: Side;
	index: number;
	title: string;
	text: string;
	/** File name or EPUB manifest href the chapter came from. */
	sourceRef: string;
	sha256: string;
};

/** A chapter without its text, for listings. */
export type ChapterInfo = Omit<Chapter, "text"> & { charCount: number };

/** Result of reading an EPUB or a folder. `skipped` lists items that were not chapters. */
export type ImportResult = {
	title: string | null;
	author: string | null;
	chapters: Chapter[];
	skipped: { sourceRef: string; reason: string }[];
};

/** Inclusive range of chapter indexes on one side. */
export type ChapterRange = { from: number; to: number };

/**
 * A run of raw chapters that covers the same story as a run of human chapters.
 * 1:1 is the common case; splits and merges are n:m. A side is null when the
 * other side has no counterpart (translator notes, a skipped chapter).
 */
export type AlignmentGroup = {
	raw: ChapterRange | null;
	human: ChapterRange | null;
	/** 0..1. Groups below the configured threshold are listed for review. */
	confidence: number;
	method: "auto" | "verified" | "manual";
};

export type TermType =
	| "character"
	| "place"
	| "organization"
	| "skill"
	| "item"
	| "title"
	| "other";

export type Gender = "male" | "female" | "other" | "unknown";

/** A term as a model reports it for one chapter (learn and prepass output). */
export type Term = {
	/** Source-language form with ruby removed (Korean particles are not stripped). */
	source: string;
	rendering: string;
	type: TermType;
	gender: Gender;
	/** Other source forms that take the same rendering. */
	aliases: string[];
};

/**
 * A glossary entry, keyed by `source`. Locked entries come from the human
 * translation (or the owner) and QC enforces them. Provisional entries come
 * from the prepass; QC only warns about them.
 */
export type GlossaryEntry = Term & {
	status: "locked" | "provisional";
	origin: "human" | "prepass" | "manual";
	/** Renderings QC also accepts, e.g. a short form or a possessive. */
	acceptedRenderings: string[];
	/** Japanese reading, when known. */
	reading: string | null;
	/** Lets a form shorter than the per-language minimum match. Off by default. */
	allowShort: boolean;
	/** Number of chapters the term was seen in. Orders the core glossary. */
	chapterCount: number;
	firstSeen: number;
	note: string | null;
};

/** The whole glossary, stored as `learned/glossary.json`. */
export type Glossary = {
	version: 1;
	sourceLang: SourceLang;
	entries: GlossaryEntry[];
};

/** A glossary entry found in a chapter, with how often. */
export type GlossaryMatch = { entry: GlossaryEntry; count: number };

/** A short source passage with the human translator's version. */
export type ExamplePassage = {
	rawIndex: number;
	source: string;
	translation: string;
};

/** How one character speaks, in a few lines. */
export type VoiceSheet = { source: string; name: string; voice: string };

/** Everything `learn` produces. Files under `learned/` are the source of truth. */
export type Learned = {
	glossary: Glossary;
	/** One page of markdown. */
	styleGuide: string;
	examples: ExamplePassage[];
	voices: VoiceSheet[];
	/** Median English chars per source char in the training pairs. Calibrates QC. */
	lengthRatio: number;
};

/**
 * `learned/` as read back, with the clearance generation it was stamped at
 * (ADR 0001). Null when it carries no stamp: never learned under schema 3, or
 * a save that failed partway.
 */
export type SavedLearned = Learned & { generation: number | null };

/**
 * Content flags from a chapter's content check (the prepass notes call).
 * `minorsInSexualContent` and `checkRefused` each block a chapter outright.
 */
export type ContentFlags = {
	sexualContent: "none" | "mild" | "explicit";
	minorsInSexualContent: boolean;
	/** The content check itself was refused, so the chapter is unchecked and never sent. */
	checkRefused: boolean;
};

/**
 * Prepass output for one raw chapter, written from the raw text and the
 * glossary in the content check's prefix. The flags alone decide whether the
 * chapter is clean (`isClean`); the summary and terms are sent only while
 * `generation` is current (ADR 0001).
 */
export type ChapterNotes = {
	rawIndex: number;
	summary: string;
	terms: Term[];
	contentFlags: ContentFlags;
	model: string;
	/** The clearance generation the summary and terms were built at. Null on rows older than schema 3. */
	generation: number | null;
	/** sha256 of the model choice and full prompt that produced them. Null when not recorded. */
	promptHash: string | null;
};

/** True when a chapter's content check ran, was answered, and found no sexual content with minors. */
export function isClean(notes: ChapterNotes | null): boolean {
	return (
		notes !== null && !notes.contentFlags.minorsInSexualContent && !notes.contentFlags.checkRefused
	);
}

/**
 * A chapter ready to send. `prefix` is identical for every chapter of a run
 * and is cached; `body` goes after the cache breakpoint.
 */
export type ChapterPrompt = {
	rawIndex: number;
	prefix: string;
	/** sha256 of `prefix`. Stored with the translation to show what produced it. */
	prefixHash: string;
	body: string;
	/** Entries found in this chapter. QC checks the locked ones. */
	matched: GlossaryMatch[];
};

/**
 * Token counts in one shape for every provider. The four input fields are
 * disjoint and sum to the total prompt size. `reasoning` is the part of
 * `output` spent on thinking, for display only; it is already billed in `output`.
 * Short and long cache writes are 5m/1h on Anthropic and 30m/12h on OpenAI.
 */
export type Usage = {
	inputUncached: number;
	cacheRead: number;
	cacheWriteShort: number;
	cacheWriteLong: number;
	output: number;
	reasoning: number;
};

export const ZERO_USAGE: Usage = {
	inputUncached: 0,
	cacheRead: 0,
	cacheWriteShort: 0,
	cacheWriteLong: 0,
	output: 0,
	reasoning: 0,
};

/** One deterministic QC result. `flag` marks the chapter; `warn` is only reported. */
export type QcFinding = { severity: "flag" | "warn" } & (
	| { check: "glossary-missing"; source: string; expected: string }
	| { check: "paragraph-ratio"; ratio: number; min: number; max: number }
	| { check: "length-ratio"; ratio: number; min: number; max: number }
	| { check: "leftover-cjk"; samples: string[] }
	| { check: "refusal-text"; excerpt: string }
	| { check: "truncated" }
	| { check: "empty" }
);

/** Fields every stored translation attempt has. */
type TranslationBase = {
	rawIndex: number;
	purpose: Extract<Purpose, "translate" | "eval">;
	runId: number;
	/** Engine and model that produced the stored result (the fallback, if it was used). */
	engine: EngineId;
	model: string;
	/**
	 * The primary choice the chapter was requested with, before any fallback.
	 * Eval identifies a configuration by this, so changing effort or thinking reruns it
	 * and a fallback answer still counts as done for the requested configuration.
	 */
	requested: ModelChoice;
	/** Engine calls made for this chapter in this run, including a fallback. */
	attempts: number;
	/** Summed over all attempts. */
	usage: Usage;
	costUsd: number;
	costIsEstimate: boolean;
	createdAt: string;
	/**
	 * The clearance generation the request was built at. The text and findings
	 * are shown, exported or sent again (judge, retry note) only while it is
	 * current (`releasedTranslation`). Null on rows older than schema 3.
	 */
	generation: number | null;
};

/**
 * The stored outcome for one chapter. `done` and `flagged` carry text;
 * `refused` and `blocked` do not. A chapter whose calls all failed stores
 * nothing, so the next run picks it up again.
 */
export type Translation = TranslationBase &
	(
		| {
				status: "done" | "flagged";
				text: string;
				findings: QcFinding[];
				prefixHash: string;
				/**
				 * `refusalKey` (sha256 of prefix and body) of the request that produced
				 * the text. A stale row is restamped when the prompt built now hashes
				 * the same (ADR 0002). Null on rows saved before schema 5.
				 */
				promptHash: string | null;
		  }
		| {
				status: "refused";
				refusedBy: EngineId[];
				/**
				 * The engines on the route its run confirmed that were never asked: a
				 * stop or a failure came while the next one waited. A plain rerun sends
				 * the chapter to these alone; an empty list leaves it to `--retry-refused`.
				 */
				unasked: EngineId[];
				detail: string;
		  }
		| { status: "blocked"; reason: "minors-in-sexual-content" | "content-check-refused" }
	);

export type TranslationStatus = Translation["status"];

/** One engine call in the spend ledger. Every call is recorded, including refusals. */
export type LedgerEntry = {
	runId: number;
	at: string;
	purpose: Purpose;
	rawIndex: number | null;
	engine: EngineId;
	model: string;
	usage: Usage;
	costUsd: number;
	costIsEstimate: boolean;
	outcome: "ok" | "refusal" | "truncated";
};

/** Model and effort for one kind of call. */
export type ModelChoice = {
	engine: EngineId;
	model: ModelId;
	effort: Effort;
	/** `off` asks the adapter to turn thinking off where the model allows it. */
	thinking: "adaptive" | "off";
};

/** Per-novel settings, stored as `tsuzuki.json`. */
export type NovelConfig = {
	book: Book;
	/** Used for translate and eval, and for the style guide in learn. */
	translate: ModelChoice;
	/** Used for the prepass and for per-chapter term extraction in learn. */
	cheap: ModelChoice;
	/** Tried once when the translate engine refuses. Null turns the retry off. */
	fallback: ModelChoice | null;
	/** Cap on total recorded spend for this novel, all purposes. Null means no cap. */
	budgetUsd: number | null;
	concurrency: number;
	/** How many of the last aligned human chapters are held out for the eval. */
	holdout: number;
	cacheTtl: "short" | "long";
	maxOutputTokens: number;
	context: {
		/** How many previous-chapter summaries go into the body. */
		summaries: number;
		/** How many characters of the previous raw chapter's end go into the body. */
		tailChars: number;
		/** How many glossary entries sit in the cached prefix. */
		coreGlossarySize: number;
	};
	qc: {
		/** Allowed output/source paragraph-count ratio. */
		paragraphRatio: { min: number; max: number };
		/** Allowed deviation from the learned length ratio, as multipliers. */
		lengthRatioBand: { min: number; max: number };
	};
	/** The last `export --with-human` choice; translate's EPUB rebuild uses it too. */
	export: { withHuman: boolean };
};

/** Defaults for everything except the book. `init` writes these out in full. */
export const DEFAULT_CONFIG: Omit<NovelConfig, "book"> = {
	translate: {
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		effort: "medium",
		thinking: "adaptive",
	},
	cheap: { engine: "claude-api", model: "claude-haiku-5-5", effort: "low", thinking: "off" },
	fallback: { engine: "openai-api", model: "gpt-6.2-sol", effort: "medium", thinking: "adaptive" },
	budgetUsd: null,
	concurrency: 4,
	holdout: 8,
	cacheTtl: "short",
	maxOutputTokens: 32_000,
	context: { summaries: 5, tailChars: 1_500, coreGlossarySize: 150 },
	qc: {
		paragraphRatio: { min: 0.6, max: 1.6 },
		lengthRatioBand: { min: 0.5, max: 1.8 },
	},
	export: { withHuman: false },
};
