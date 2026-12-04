// The SQLite store of one novel (bun:sqlite). Schema: docs/ARCHITECTURE.md section 3.

import { Database } from "bun:sqlite";
import type {
	ManagedFile,
	RunRecord,
	SavedTranslation,
	SpendRow,
	Store,
	TranslationInfo,
} from "../core/store.ts";
import {
	type AlignmentGroup,
	type Chapter,
	type ChapterInfo,
	type ChapterNotes,
	type ChapterRange,
	type ContentFlags,
	type EngineId,
	isClean,
	type LedgerEntry,
	type ModelChoice,
	type Purpose,
	type QcFinding,
	type Side,
	type Term,
	type Translation,
	type TranslationStatus,
	type Usage,
} from "../core/types.ts";

/**
 * Schema version this code writes. A database with a newer one is refused; an
 * older one is upgraded on open. 3 replaced the notes' basis with clearance
 * stamps (ADR 0001). 4 added the refused prompts and records blocked texts
 * when a flag lands. 5 added `translations.prompt_hash` for restamps (ADR 0002).
 * 6 added `managed_files`, the files cleanup may delete (ADR 0002), and 7 the hash
 * of what Tsuzuki published at each path, `managed_files.sha256`.
 */
export const SCHEMA_VERSION = 7;

/** Meta keys only the store writes; `setMeta` refuses them. */
const RESERVED_META = new Set([
	"clearance_generation",
	"clearance_reason",
	"clearance_raised_run",
	"holdout_raw_from",
]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS chapters (
  side TEXT NOT NULL CHECK (side IN ('raw','human')),
  idx INTEGER NOT NULL,
  title TEXT NOT NULL, text TEXT NOT NULL, char_count INTEGER NOT NULL,
  source_ref TEXT NOT NULL, sha256 TEXT NOT NULL,
  PRIMARY KEY (side, idx));

CREATE TABLE IF NOT EXISTS alignment (
  pos INTEGER PRIMARY KEY,
  raw_from INTEGER, raw_to INTEGER, human_from INTEGER, human_to INTEGER,
  confidence REAL NOT NULL, method TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS chapter_notes (
  raw_idx INTEGER PRIMARY KEY, summary TEXT NOT NULL,
  terms_json TEXT NOT NULL, flags_json TEXT NOT NULL,
  model TEXT NOT NULL, created_at TEXT NOT NULL,
  generation INTEGER, prompt_hash TEXT);
-- Raw texts once flagged or refused, so the same text at any index, now or reimported, is blocked too.
CREATE TABLE IF NOT EXISTS blocked_texts (
  sha256 TEXT PRIMARY KEY, flags_json TEXT NOT NULL, model TEXT NOT NULL);
-- Prompts (refusalKey: prefix and body) refused for naming minors; the clearance gate never sends one again.
CREATE TABLE IF NOT EXISTS refused_prompts (
  prompt_hash TEXT PRIMARY KEY, model TEXT NOT NULL, created_at TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT, command TEXT NOT NULL,
  started_at TEXT NOT NULL, ended_at TEXT, outcome TEXT);

CREATE TABLE IF NOT EXISTS translations (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  raw_idx INTEGER NOT NULL, purpose TEXT NOT NULL,
  is_current INTEGER NOT NULL, run_id INTEGER NOT NULL REFERENCES runs(id),
  status TEXT NOT NULL,
  engine TEXT NOT NULL, model TEXT NOT NULL, requested_json TEXT NOT NULL,
  attempts INTEGER NOT NULL,
  text TEXT,
  detail_json TEXT NOT NULL,
  usage_json TEXT NOT NULL, cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL,
  created_at TEXT NOT NULL, generation INTEGER, prompt_hash TEXT);
CREATE UNIQUE INDEX IF NOT EXISTS translations_current
  ON translations (raw_idx, purpose) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, at TEXT NOT NULL,
  purpose TEXT NOT NULL, raw_idx INTEGER, engine TEXT NOT NULL, model TEXT NOT NULL,
  input_uncached INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write_short INTEGER NOT NULL, cache_write_long INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
  cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL, outcome TEXT NOT NULL);

-- Files Tsuzuki wrote and the hash of what it published there; cleanup deletes nothing else (ADR 0002).
CREATE TABLE IF NOT EXISTS managed_files (
  path TEXT PRIMARY KEY, kind TEXT NOT NULL, run_id INTEGER, raw_idx INTEGER, sha256 TEXT);
`;

type Bindings = Record<string, string | number | null>;

type ChapterInfoRow = {
	side: Side;
	idx: number;
	title: string;
	char_count: number;
	source_ref: string;
	sha256: string;
};
type ChapterRow = ChapterInfoRow & { text: string };

type AlignmentRow = {
	raw_from: number | null;
	raw_to: number | null;
	human_from: number | null;
	human_to: number | null;
	confidence: number;
	method: AlignmentGroup["method"];
};

type NotesRow = {
	raw_idx: number;
	summary: string;
	terms_json: string;
	flags_json: string;
	model: string;
	/** Null for notes saved before schema 3. */
	generation: number | null;
	prompt_hash: string | null;
};

type TranslationRow = {
	id: number;
	raw_idx: number;
	purpose: Translation["purpose"];
	run_id: number;
	status: TranslationStatus;
	engine: EngineId;
	model: string;
	requested_json: string;
	attempts: number;
	text: string | null;
	detail_json: string;
	usage_json: string;
	cost_usd: number;
	cost_is_estimate: number;
	created_at: string;
	generation: number | null;
	/** Null on rows without text and rows saved before schema 5. */
	prompt_hash: string | null;
};

/** A translations row without its text, with the release predicate as 0 or 1. */
type TranslationInfoRow = Pick<
	TranslationRow,
	| "id"
	| "raw_idx"
	| "purpose"
	| "status"
	| "engine"
	| "model"
	| "cost_usd"
	| "cost_is_estimate"
	| "created_at"
> & { released: number; refused_by: string };

type SpendQueryRow = {
	purpose: Purpose;
	engine: EngineId;
	model: string;
	calls: number;
	cost_usd: number;
	has_estimate: number;
};

type ManagedRow = {
	path: string;
	kind: ManagedFile["kind"];
	run_id: number | null;
	raw_idx: number | null;
	sha256: string | null;
};

type RunRow = {
	id: number;
	command: string;
	started_at: string;
	ended_at: string | null;
	outcome: string | null;
};

// Status-specific fields of each Translation variant, as stored in detail_json.
// Rows from schema 2 may also hold a `basis`; it is ignored on read.
type DoneDetail = { findings: QcFinding[]; prefixHash: string };
// `unasked` is absent on rows saved before round 6, read as none.
type RefusedDetail = { refusedBy: EngineId[]; unasked?: EngineId[]; detail: string };
type BlockedDetail = { reason: Extract<Translation, { status: "blocked" }>["reason"] };

/**
 * Thrown by an open with `upgrade: false` of a database that needs creating or
 * upgrading. Every command that takes the novel's lock upgrades it; export is
 * the one that spends nothing and needs no arguments.
 */
export const NEEDS_UPGRADE =
	'This novel was last used by an older Tsuzuki. Run "tsuzuki export" in its folder once to upgrade it; that spends nothing.';

/**
 * Opens (or creates) the database at `path`, which may be ":memory:". Creates
 * the schema on first open, upgrades an older one, turns on WAL, foreign keys
 * and a 5 s busy timeout, and throws if the file was written by a newer schema
 * version. With `upgrade: false` (an open without the novel's lock) it writes
 * nothing, its journal mode included (U72), and is `query_only`, so a write
 * through it throws: a missing or older database throws `NEEDS_UPGRADE` instead.
 */
export function openStore(path: string, options: { upgrade?: boolean } = {}): Store {
	const upgrade = options.upgrade ?? true;
	let db: Database;
	try {
		db = new Database(path, { readwrite: true, create: upgrade, strict: true });
	} catch (error) {
		if (upgrade) throw error;
		throw new Error(NEEDS_UPGRADE);
	}
	try {
		// Wait up to 5 s for another process's write instead of failing with "database is locked".
		db.run("PRAGMA busy_timeout = 5000");
		db.run("PRAGMA foreign_keys = ON");
		if (upgrade) {
			// Switching the journal mode rewrites the file's header, so only the writing open does it.
			db.run("PRAGMA journal_mode = WAL");
			db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		} else {
			// An open without the lock is a read: SQLite refuses any write through it.
			db.run("PRAGMA query_only = ON");
		}
		const found = schemaVersion(db);
		if (found && Number(found.value) > SCHEMA_VERSION) {
			throw new Error(
				`${path} has schema version ${found.value}; this Tsuzuki understands up to ${SCHEMA_VERSION}. Update Tsuzuki.`,
			);
		}
		// An up-to-date database opens without writing, so status and export never wait on a run
		// (a read transaction that upgrades to a write fails at once, busy timeout or not).
		if (found?.value !== String(SCHEMA_VERSION)) {
			if (!upgrade) throw new Error(NEEDS_UPGRADE);
			const setMeta = db.query<unknown, Bindings>(
				"INSERT OR REPLACE INTO meta (key, value) VALUES ($key, $value)",
			);
			const from = found ? Number(found.value) : null;
			db.transaction(() => {
				db.run(SCHEMA);
				if (from !== null && from < 3) upgradeTo3(db);
				if (from !== null && from < 5) upgradeTo5(db);
				if (from !== null && from < 7) upgradeTo7(db);
				// Schema 3 keeps its generation, raised when the upgrade flagged a clean chapter.
				const flagged = from !== null && upgradeTo4(db);
				if (from === null || from < 3) {
					setMeta.run({ key: "clearance_generation", value: "1" });
				} else if (flagged) {
					db.run(
						"UPDATE meta SET value = CAST(value AS INTEGER) + 1 WHERE key = 'clearance_generation'",
					);
					setMeta.run({
						key: "clearance_reason",
						value: "raw chapters with the same text as a blocked chapter were flagged",
					});
				}
				setMeta.run({ key: "schema_version", value: String(SCHEMA_VERSION) });
			})();
		}
	} catch (error) {
		db.close();
		throw error;
	}
	return createStore(db);
}

// The stored schema version, or null for a database without one (or without a meta table).
function schemaVersion(db: Database): { value: string } | null {
	const hasMeta = db
		.query<{ found: number }, Bindings>(
			"SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = 'meta'",
		)
		.get({});
	if (!hasMeta) return null;
	return db
		.query<{ value: string }, Bindings>("SELECT value FROM meta WHERE key = 'schema_version'")
		.get({});
}

/**
 * Schema 1 or 2 → 3 (ADR 0001): stamp columns in, `basis_json` out, cached
 * terms keyed by group and the learned stamp dropped, and the reason recorded.
 * Every existing stamp is NULL, so every derived artifact is stale; flags are kept.
 */
function upgradeTo3(db: Database): void {
	const columnsOf = (table: string) =>
		db
			.query<{ name: string }, Bindings>(`PRAGMA table_info(${table})`)
			.all({})
			.map((c) => c.name);
	const added = [
		["chapter_notes", "generation", "INTEGER"],
		["chapter_notes", "prompt_hash", "TEXT"],
		["translations", "generation", "INTEGER"],
	] as const;
	for (const [table, column, type] of added) {
		if (!columnsOf(table).includes(column))
			db.run(`ALTER TABLE ${table} ADD COLUMN ${column} ${type}`);
	}
	if (columnsOf("chapter_notes").includes("basis_json")) {
		db.run("ALTER TABLE chapter_notes DROP COLUMN basis_json");
	}
	db.run("DELETE FROM meta WHERE key LIKE 'learn:terms:%' OR key = 'learned_generation'");
	db.run(
		"INSERT OR REPLACE INTO meta (key, value) VALUES ('clearance_reason', 'this novel folder was last used by an older Tsuzuki')",
	);
}

/**
 * Schema 3 or 4 → 5 (ADR 0002): translations gain `prompt_hash`, NULL on every
 * existing row. Rows keep their generation, so they stay released; the next
 * raise makes them stale without a restamp. Nothing is raised.
 */
function upgradeTo5(db: Database): void {
	const columns = db
		.query<{ name: string }, Bindings>("PRAGMA table_info(translations)")
		.all({})
		.map((c) => c.name);
	if (!columns.includes("prompt_hash"))
		db.run("ALTER TABLE translations ADD COLUMN prompt_hash TEXT");
}

/**
 * Schema 6 → 7: `managed_files` gains `sha256`, NULL on every existing row.
 * Such a record proves nothing about the file now at its path, so cleanup
 * forgets it and leaves the file; the next write of the path records it again.
 */
function upgradeTo7(db: Database): void {
	const columns = db
		.query<{ name: string }, Bindings>("PRAGMA table_info(managed_files)")
		.all({})
		.map((c) => c.name);
	if (!columns.includes("sha256")) db.run("ALTER TABLE managed_files ADD COLUMN sha256 TEXT");
}

// SQL true when a notes row (alias n) is not clean.
const NOT_CLEAN =
	"(IFNULL(json_extract(n.flags_json, '$.minorsInSexualContent'), 0) OR IFNULL(json_extract(n.flags_json, '$.checkRefused'), 0))";

/**
 * Any schema → 4 (`refused_prompts` comes with SCHEMA): blocked texts are now
 * recorded when a flag lands, so the hash of every raw chapter whose notes are
 * not clean is recorded, and every other raw chapter with that text gets its
 * flags. Returns true when one of those had clean notes.
 */
function upgradeTo4(db: Database): boolean {
	db.run(
		`INSERT OR IGNORE INTO blocked_texts (sha256, flags_json, model)
		 SELECT c.sha256, n.flags_json, n.model FROM chapter_notes n
		 JOIN chapters c ON c.side = 'raw' AND c.idx = n.raw_idx WHERE ${NOT_CLEAN}`,
	);
	const { changes } = db.run(
		`UPDATE chapter_notes AS n SET summary = '', terms_json = '[]', flags_json = b.flags_json,
		   model = b.model, generation = NULL, prompt_hash = NULL
		 FROM chapters c JOIN blocked_texts b ON b.sha256 = c.sha256
		 WHERE c.side = 'raw' AND c.idx = n.raw_idx AND NOT ${NOT_CLEAN}`,
	);
	db.query<unknown, Bindings>(
		`INSERT OR IGNORE INTO chapter_notes (raw_idx, summary, terms_json, flags_json, model, created_at)
		 SELECT c.idx, '', '[]', b.flags_json, b.model, $now FROM chapters c
		 JOIN blocked_texts b ON b.sha256 = c.sha256 WHERE c.side = 'raw'`,
	).run({ now: new Date().toISOString() });
	return changes > 0;
}

// SQL true when the translations row `t` (a table name or alias) is released: built at the
// current clearance generation, and its raw chapter's notes do not block it (ADR 0002).
const released = (t: string) =>
	`(${t}.generation = (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'clearance_generation')
	  AND NOT EXISTS (SELECT 1 FROM chapter_notes n WHERE n.raw_idx = ${t}.raw_idx AND ${NOT_CLEAN}))`;

// SQL true when every raw chapter of alignment group `a` has clean notes.
const PAIR_CLEAN = `a.raw_from IS NOT NULL AND a.raw_to IS NOT NULL
	AND (SELECT COUNT(*) FROM chapter_notes n
	     WHERE n.raw_idx BETWEEN a.raw_from AND a.raw_to AND NOT ${NOT_CLEAN}) = a.raw_to - a.raw_from + 1`;

// The chapter of `side` whose title and text may be shown (`Store.releasedChapter`). Raw: no
// notes that block it. Human: in at least one group with a raw side, and only in groups whose
// raw chapters all have clean notes (H7).
const RELEASED_CHAPTER = {
	raw: `SELECT c.* FROM chapters c WHERE c.side = 'raw' AND c.idx = $idx
	      AND NOT EXISTS (SELECT 1 FROM chapter_notes n WHERE n.raw_idx = c.idx AND ${NOT_CLEAN})`,
	human: `SELECT c.* FROM chapters c WHERE c.side = 'human' AND c.idx = $idx
	        AND EXISTS (SELECT 1 FROM alignment a
	                    WHERE a.human_from <= c.idx AND c.idx <= a.human_to AND a.raw_from IS NOT NULL)
	        AND NOT EXISTS (SELECT 1 FROM alignment a
	                        WHERE a.human_from <= c.idx AND c.idx <= a.human_to AND NOT (${PAIR_CLEAN}))`,
} as const satisfies Record<Side, string>;

// The columns of a TranslationInfoRow, from translations aliased `t`.
const INFO_COLUMNS = `t.id, t.raw_idx, t.purpose, t.status, t.engine, t.model, t.cost_usd,
	t.cost_is_estimate, t.created_at, ${released("t")} AS released,
	CASE WHEN t.status = 'refused' THEN json_extract(t.detail_json, '$.refusedBy') ELSE '[]' END AS refused_by`;

function createStore(db: Database): Store {
	const now = () => new Date().toISOString();
	// Runs one statement with named bindings ($name in SQL, name in params).
	const exec = (sql: string, params: Bindings = {}) => db.query<unknown, Bindings>(sql).run(params);

	const insertLedger = db.query<unknown, Bindings>(
		`INSERT INTO ledger (run_id, at, purpose, raw_idx, engine, model,
		   input_uncached, cache_read, cache_write_short, cache_write_long, output, reasoning,
		   cost_usd, cost_is_estimate, outcome)
		 VALUES ($runId, $at, $purpose, $rawIdx, $engine, $model,
		   $inputUncached, $cacheRead, $cacheWriteShort, $cacheWriteLong, $output, $reasoning,
		   $costUsd, $costIsEstimate, $outcome)`,
	);
	const appendLedger = (entries: LedgerEntry[]) => {
		for (const e of entries) {
			insertLedger.run({
				runId: e.runId,
				at: e.at,
				purpose: e.purpose,
				rawIdx: e.rawIndex,
				engine: e.engine,
				model: e.model,
				...e.usage,
				costUsd: e.costUsd,
				costIsEstimate: e.costIsEstimate ? 1 : 0,
				outcome: e.outcome,
			});
		}
	};

	const rangeClause = (column: string, range: ChapterRange | undefined) =>
		range ? `AND ${column} BETWEEN $from AND $to` : "";
	const rangeBindings = (range: ChapterRange | undefined): Bindings =>
		range ? { from: range.from, to: range.to } : {};

	const getMeta = (key: string) =>
		db.query<{ value: string }, Bindings>("SELECT value FROM meta WHERE key = $key").get({ key })
			?.value ?? null;
	const writeMeta = (key: string, value: string) =>
		exec("INSERT OR REPLACE INTO meta (key, value) VALUES ($key, $value)", { key, value });
	const clearance = () => Number(getMeta("clearance_generation"));
	// The only writer of the clearance generation. Callers run inside the transaction of the
	// write that makes existing derived data wrong (ADR 0001). Records the highest run id too,
	// so a page can tell whether a run started since (U31).
	const bump = (reason: string) => {
		writeMeta("clearance_generation", String(clearance() + 1));
		writeMeta("clearance_reason", reason);
		const lastRun = db
			.query<{ id: number }, Bindings>("SELECT COALESCE(MAX(id), 0) AS id FROM runs")
			.get({});
		writeMeta("clearance_raised_run", String(lastRun?.id ?? 0));
	};

	// The current row of (rawIndex, purpose), only when `onlyReleased` finds it released.
	const translationRow = (rawIndex: number, purpose: string, onlyReleased: boolean) => {
		const row = db
			.query<TranslationRow, Bindings>(
				`SELECT t.* FROM translations t
				 WHERE t.raw_idx = $rawIdx AND t.purpose = $purpose AND t.is_current = 1
				 ${onlyReleased ? `AND ${released("t")}` : ""}`,
			)
			.get({ rawIdx: rawIndex, purpose });
		return row ? toTranslation(row) : null;
	};

	const getNotes = (rawIndex: number) => {
		const row = db
			.query<NotesRow, Bindings>("SELECT * FROM chapter_notes WHERE raw_idx = $rawIdx")
			.get({ rawIdx: rawIndex });
		return row ? toNotes(row) : null;
	};

	const insertNotes = (notes: ChapterNotes) =>
		exec(
			`INSERT OR REPLACE INTO chapter_notes (raw_idx, summary, terms_json, flags_json, model, created_at, generation, prompt_hash)
			 VALUES ($rawIdx, $summary, $terms, $flags, $model, $createdAt, $generation, $promptHash)`,
			{
				rawIdx: notes.rawIndex,
				summary: notes.summary,
				terms: JSON.stringify(notes.terms),
				flags: JSON.stringify(notes.contentFlags),
				model: notes.model,
				createdAt: now(),
				generation: notes.generation,
				promptHash: notes.promptHash,
			},
		);
	const rawHash = (rawIdx: number) =>
		db
			.query<{ sha256: string }, Bindings>(
				"SELECT sha256 FROM chapters WHERE side = 'raw' AND idx = $rawIdx",
			)
			.get({ rawIdx })?.sha256 ?? null;
	const blockedFlags = (sha256: string): ContentFlags | null => {
		const row = db
			.query<{ flags_json: string }, Bindings>(
				"SELECT flags_json FROM blocked_texts WHERE sha256 = $sha256",
			)
			.get({ sha256 });
		return row ? JSON.parse(row.flags_json) : null;
	};

	// Records `sha256` as blocked with `flags`; a minors record is never replaced by a refused check.
	const recordBlocked = (sha256: string, flags: ContentFlags, model: string) =>
		exec(
			`INSERT INTO blocked_texts VALUES ($sha256, $flags, $model)
			 ON CONFLICT (sha256) DO UPDATE SET flags_json = excluded.flags_json, model = excluded.model
			 WHERE NOT IFNULL(json_extract(blocked_texts.flags_json, '$.minorsInSexualContent'), 0)`,
			{ sha256, flags: JSON.stringify(flags), model },
		);

	// Saves notes inside the caller's transaction (A24). Clean notes for a text once blocked are
	// saved with its flags. Notes that are not clean record the text as blocked (`recordBlocked`)
	// and flag every other raw chapter with that text that is
	// still clean or unchecked. Returns the raw chapters whose clean notes this replaced.
	const writeNotes = (notes: ChapterNotes): number[] => {
		const stored = getNotes(notes.rawIndex);
		if (stored && !isClean(stored) && isClean(notes)) {
			throw new Error(
				`Raw chapter ${notes.rawIndex} is blocked; its notes clear only when its text is reimported changed`,
			);
		}
		const sha256 = rawHash(notes.rawIndex);
		const known = sha256 === null ? null : blockedFlags(sha256);
		const saved =
			isClean(notes) && known ? { ...notes, summary: "", terms: [], contentFlags: known } : notes;
		insertNotes(saved);
		const lost = isClean(stored) && !isClean(saved) ? [notes.rawIndex] : [];
		if (sha256 === null || isClean(saved)) return lost;
		recordBlocked(sha256, saved.contentFlags, saved.model);
		const copies = db
			.query<{ idx: number }, Bindings>(
				"SELECT idx FROM chapters WHERE side = 'raw' AND sha256 = $sha256 AND idx != $rawIdx",
			)
			.all({ sha256, rawIdx: notes.rawIndex });
		for (const { idx } of copies) {
			const copy = getNotes(idx);
			if (copy && !isClean(copy)) continue;
			insertNotes({
				rawIndex: idx,
				summary: "",
				terms: [],
				contentFlags: saved.contentFlags,
				model: saved.model,
				generation: null,
				promptHash: null,
			});
			if (copy) lost.push(idx);
		}
		return lost;
	};
	// The clause a raise for `lost` saves as its reason.
	const lostReason = (lost: number[], minors: boolean) => {
		const chapters =
			lost.length === 1 ? `raw chapter ${lost[0]}` : `raw chapters ${lost.join(", ")}`;
		return minors
			? `${chapters} ${lost.length === 1 ? "was" : "were"} flagged for sexual content involving minors`
			: `the content check of ${chapters} was refused`;
	};

	const getAlignment = (): AlignmentGroup[] =>
		db
			.query<AlignmentRow, Bindings>("SELECT * FROM alignment ORDER BY pos")
			.all({})
			.map((row) => ({
				raw: toRange(row.raw_from, row.raw_to),
				human: toRange(row.human_from, row.human_to),
				confidence: row.confidence,
				method: row.method,
			}));

	return {
		close: () => db.close(),

		// Chapters that existed before with another hash or title, or are gone, invalidate what
		// was derived from them: the alignment, and for raw chapters their notes and current
		// translations (older rows and the ledger are kept), and raise the generation.
		// New chapters invalidate nothing. A raw text whose notes were not clean is remembered
		// by hash, and gets those flags back whenever it is imported again.
		replaceChapters: db.transaction((side: Side, chapters: Chapter[]) => {
			const incoming = new Map(chapters.map((c) => [c.index, `${c.sha256}\n${c.title}`]));
			const changed = db
				.query<{ idx: number; sha256: string; title: string }, Bindings>(
					"SELECT idx, sha256, title FROM chapters WHERE side = $side",
				)
				.all({ side })
				.filter((row) => incoming.get(row.idx) !== `${row.sha256}\n${row.title}`);
			if (changed.length > 0) {
				db.run("DELETE FROM alignment");
				bump(`${side} chapters were reimported with changed text`);
			}
			if (side === "raw") {
				for (const { idx: rawIdx, sha256 } of changed) {
					const notes = getNotes(rawIdx);
					if (notes && !isClean(notes)) recordBlocked(sha256, notes.contentFlags, notes.model);
					exec("DELETE FROM chapter_notes WHERE raw_idx = $rawIdx", { rawIdx });
					const stale =
						"UPDATE translations SET is_current = 0 WHERE raw_idx = $rawIdx AND is_current = 1";
					exec(stale, { rawIdx });
				}
			}
			exec("DELETE FROM chapters WHERE side = $side", { side });
			const insert = db.query<unknown, Bindings>(
				`INSERT INTO chapters (side, idx, title, text, char_count, source_ref, sha256)
				 VALUES ($side, $idx, $title, $text, $charCount, $sourceRef, $sha256)`,
			);
			for (const c of chapters) {
				// A chapter carries its own side; storing it under another would corrupt both lists.
				if (c.side !== side) throw new Error(`Chapter ${c.index} is ${c.side}, not ${side}`);
				insert.run({
					side,
					idx: c.index,
					title: c.title,
					text: c.text,
					charCount: Array.from(c.text).length,
					sourceRef: c.sourceRef,
					sha256: c.sha256,
				});
			}
			exec(
				`INSERT OR IGNORE INTO chapter_notes (raw_idx, summary, terms_json, flags_json, model, created_at)
				 SELECT c.idx, '', '[]', b.flags_json, b.model, $now FROM chapters c
				 JOIN blocked_texts b ON b.sha256 = c.sha256 WHERE c.side = 'raw'`,
				{ now: now() },
			);
		}),

		chapterCount: (side) =>
			db
				.query<{ n: number }, Bindings>("SELECT COUNT(*) AS n FROM chapters WHERE side = $side")
				.get({ side })?.n ?? 0,

		getChapter: (side, index) => {
			const row = db
				.query<ChapterRow, Bindings>("SELECT * FROM chapters WHERE side = $side AND idx = $idx")
				.get({ side, idx: index });
			return row ? toChapter(row) : null;
		},

		releasedChapter: (side, index) => {
			const row = db.query<ChapterRow, Bindings>(RELEASED_CHAPTER[side]).get({ idx: index });
			return row ? toChapter(row) : null;
		},

		listChapters: (side, range) =>
			db
				.query<ChapterInfoRow, Bindings>(
					`SELECT side, idx, title, char_count, source_ref, sha256 FROM chapters
					 WHERE side = $side ${rangeClause("idx", range)} ORDER BY idx`,
				)
				.all({ side, ...rangeBindings(range) })
				.map(toChapterInfo),

		saveAlignment: db.transaction((groups: AlignmentGroup[]) => {
			const ranges = (list: AlignmentGroup[]) =>
				JSON.stringify(list.map(({ raw, human }) => [raw?.from, raw?.to, human?.from, human?.to]));
			if (ranges(getAlignment()) !== ranges(groups)) bump("the alignment changed");
			db.run("DELETE FROM alignment");
			const insert = db.query<unknown, Bindings>(
				`INSERT INTO alignment (pos, raw_from, raw_to, human_from, human_to, confidence, method)
				 VALUES ($pos, $rawFrom, $rawTo, $humanFrom, $humanTo, $confidence, $method)`,
			);
			groups.forEach((g, pos) => {
				insert.run({
					pos,
					rawFrom: g.raw?.from ?? null,
					rawTo: g.raw?.to ?? null,
					humanFrom: g.human?.from ?? null,
					humanTo: g.human?.to ?? null,
					confidence: g.confidence,
					method: g.method,
				});
			});
		}),

		getAlignment,

		// A flag never clears here, and a chapter that loses its clearance raises the generation.
		saveNotes: db.transaction((notes: ChapterNotes) => {
			const lost = writeNotes(notes);
			if (lost.length > 0) {
				const minors = getNotes(notes.rawIndex)?.contentFlags.minorsInSexualContent === true;
				bump(lostReason(lost, minors));
			}
		}),

		blockForMinors: db.transaction(
			(subjects: ChapterRange[], refusalKey: string, model: string) => {
				exec("INSERT OR IGNORE INTO refused_prompts VALUES ($refusalKey, $model, $at)", {
					refusalKey,
					model,
					at: now(),
				});
				const lost = new Set<number>();
				for (const { from, to } of subjects) {
					for (let rawIndex = from; rawIndex <= to; rawIndex++) {
						if (rawHash(rawIndex) === null) continue;
						const stored = getNotes(rawIndex);
						const flagged = writeNotes({
							rawIndex,
							summary: "",
							terms: [],
							contentFlags: {
								sexualContent: stored?.contentFlags.sexualContent ?? "none",
								minorsInSexualContent: true,
								checkRefused: false,
							},
							model,
							generation: null,
							promptHash: null,
						});
						for (const index of flagged) lost.add(index);
					}
				}
				const sorted = [...lost].sort((a, b) => a - b);
				if (sorted.length > 0) bump(lostReason(sorted, true));
			},
		),

		isRefusedPrompt: (refusalKey) =>
			db
				.query<{ found: number }, Bindings>(
					"SELECT 1 AS found FROM refused_prompts WHERE prompt_hash = $refusalKey",
				)
				.get({ refusalKey })?.found === 1,

		getNotes,

		listNotes: (range) =>
			db
				.query<NotesRow, Bindings>(
					`SELECT * FROM chapter_notes WHERE 1 = 1 ${rangeClause("raw_idx", range)} ORDER BY raw_idx`,
				)
				.all(rangeBindings(range))
				.map(toNotes),

		saveTranslation: db.transaction((t: Translation, ledger: LedgerEntry[]) => {
			const { text, detail } = splitTranslation(t);
			exec(
				"UPDATE translations SET is_current = 0 WHERE raw_idx = $rawIdx AND purpose = $purpose AND is_current = 1",
				{ rawIdx: t.rawIndex, purpose: t.purpose },
			);
			exec(
				`INSERT INTO translations (raw_idx, purpose, is_current, run_id, status, engine, model,
				   requested_json, attempts, text, detail_json, usage_json, cost_usd, cost_is_estimate,
				   created_at, generation, prompt_hash)
				 VALUES ($rawIdx, $purpose, 1, $runId, $status, $engine, $model,
				   $requested, $attempts, $text, $detail, $usage, $costUsd, $costIsEstimate, $createdAt,
				   $generation, $promptHash)`,
				{
					rawIdx: t.rawIndex,
					purpose: t.purpose,
					runId: t.runId,
					status: t.status,
					engine: t.engine,
					model: t.model,
					requested: JSON.stringify(t.requested),
					attempts: t.attempts,
					text,
					detail: JSON.stringify(detail),
					usage: JSON.stringify(t.usage),
					costUsd: t.costUsd,
					costIsEstimate: t.costIsEstimate ? 1 : 0,
					createdAt: t.createdAt,
					generation: t.generation,
					promptHash: t.status === "done" || t.status === "flagged" ? t.promptHash : null,
				},
			);
			appendLedger(ledger);
		}),

		latestTranslation: (rawIndex, purpose) => translationRow(rawIndex, purpose, false),

		releasedTranslation: (rawIndex, purpose) => translationRow(rawIndex, purpose, true),

		translationInfo: (rawIndex, purpose) => {
			const row = db
				.query<TranslationInfoRow, Bindings>(
					`SELECT ${INFO_COLUMNS} FROM translations t
					 WHERE t.raw_idx = $rawIdx AND t.purpose = $purpose AND t.is_current = 1`,
				)
				.get({ rawIdx: rawIndex, purpose });
			return row ? toTranslationInfo(row) : null;
		},

		// Current rows only, in chapter order.
		listTranslations: (purpose) =>
			db
				.query<TranslationInfoRow, Bindings>(
					`SELECT ${INFO_COLUMNS} FROM translations t
					 WHERE t.purpose = $purpose AND t.is_current = 1 ORDER BY t.raw_idx`,
				)
				.all({ purpose })
				.map(toTranslationInfo),

		// Raises only a stale current done or flagged row whose prompt hash is the one given, only
		// while the counter is still `generation`, and never one of a blocked chapter, so a
		// restamped row is always released. One statement, so the counter check and the write
		// cannot be split by another connection's raise.
		restampTranslation: (rawIndex, purpose, promptHash, generation) =>
			exec(
				`UPDATE translations SET generation = $generation
				 WHERE raw_idx = $rawIdx AND purpose = $purpose AND is_current = 1
				   AND status IN ('done', 'flagged') AND prompt_hash = $promptHash
				   AND generation IS NOT $generation
				   AND $generation = (SELECT CAST(value AS INTEGER) FROM meta WHERE key = 'clearance_generation')
				   AND NOT EXISTS (SELECT 1 FROM chapter_notes n WHERE n.raw_idx = translations.raw_idx AND ${NOT_CLEAN})`,
				{ rawIdx: rawIndex, purpose, promptHash, generation },
			).changes > 0,

		// BEGIN DEFERRED takes its read snapshot at the first read and holds it to COMMIT. Inside
		// another transaction it becomes a savepoint of that one, which already sees one state.
		snapshot: (read) => db.transaction(read).deferred(),

		addLedger: db.transaction(appendLedger),

		totalSpendUsd: () =>
			db
				.query<{ total: number }, Bindings>(
					"SELECT COALESCE(SUM(cost_usd), 0) AS total FROM ledger",
				)
				.get({})?.total ?? 0,

		spendByPurpose: () =>
			db
				.query<SpendQueryRow, Bindings>(
					`SELECT purpose, engine, model, COUNT(*) AS calls, SUM(cost_usd) AS cost_usd,
					   MAX(cost_is_estimate) AS has_estimate
					 FROM ledger GROUP BY purpose, engine, model ORDER BY purpose, engine, model`,
				)
				.all({})
				.map(
					(row): SpendRow => ({
						purpose: row.purpose,
						engine: row.engine,
						model: row.model,
						calls: row.calls,
						costUsd: row.cost_usd,
						hasEstimate: row.has_estimate === 1,
					}),
				),

		startRun: (command) =>
			Number(
				exec("INSERT INTO runs (command, started_at) VALUES ($command, $at)", {
					command,
					at: now(),
				}).lastInsertRowid,
			),

		endRun: (runId, outcome) => {
			exec("UPDATE runs SET ended_at = $at, outcome = $outcome WHERE id = $id", {
				id: runId,
				at: now(),
				outcome,
			});
		},

		listRuns: () =>
			db
				.query<RunRow, Bindings>("SELECT * FROM runs ORDER BY id")
				.all({})
				.map(
					(row): RunRecord => ({
						id: row.id,
						command: row.command,
						startedAt: row.started_at,
						endedAt: row.ended_at,
						outcome: row.outcome,
					}),
				),

		clearance,

		clearanceReason: () => getMeta("clearance_reason"),

		clearanceRaisedAfterRun: () => {
			const value = getMeta("clearance_raised_run");
			return value === null ? null : Number(value);
		},

		setHoldout: db.transaction((rawFrom: number) => {
			const stored = getMeta("holdout_raw_from");
			if (stored !== null && stored !== String(rawFrom)) bump("the holdout changed");
			writeMeta("holdout_raw_from", String(rawFrom));
		}),

		recordFile: (file) =>
			exec(
				`INSERT OR REPLACE INTO managed_files (path, kind, run_id, raw_idx, sha256)
				 VALUES ($path, $kind, $runId, $rawIdx, $sha256)`,
				{
					path: file.path,
					kind: file.kind,
					runId: file.runId,
					rawIdx: file.rawIndex,
					sha256: file.sha256,
				},
			),

		managedFiles: () =>
			db
				.query<ManagedRow, Bindings>("SELECT * FROM managed_files ORDER BY path")
				.all({})
				.map(
					(row): ManagedFile => ({
						path: row.path,
						kind: row.kind,
						runId: row.run_id,
						rawIndex: row.raw_idx,
						sha256: row.sha256,
					}),
				),

		forgetFile: (path) => exec("DELETE FROM managed_files WHERE path = $path", { path }),

		getMeta,

		setMeta: (key, value) => {
			if (RESERVED_META.has(key)) throw new Error(`Meta ${key} is written only by the store`);
			writeMeta(key, value);
		},
	};
}

function toChapter(row: ChapterRow): Chapter {
	return {
		side: row.side,
		index: row.idx,
		title: row.title,
		text: row.text,
		sourceRef: row.source_ref,
		sha256: row.sha256,
	};
}

function toTranslationInfo(row: TranslationInfoRow): TranslationInfo {
	return {
		id: row.id,
		rawIndex: row.raw_idx,
		purpose: row.purpose,
		status: row.status,
		engine: row.engine,
		model: row.model,
		costUsd: row.cost_usd,
		costIsEstimate: row.cost_is_estimate === 1,
		createdAt: row.created_at,
		released: row.released === 1,
		// A JSON array of engine ids, as splitTranslation wrote it.
		refusedBy: JSON.parse(row.refused_by),
	};
}

function toChapterInfo(row: ChapterInfoRow): ChapterInfo {
	return {
		side: row.side,
		index: row.idx,
		title: row.title,
		sourceRef: row.source_ref,
		sha256: row.sha256,
		charCount: row.char_count,
	};
}

function toRange(from: number | null, to: number | null): ChapterRange | null {
	return from === null || to === null ? null : { from, to };
}

function toNotes(row: NotesRow): ChapterNotes {
	const terms: Term[] = JSON.parse(row.terms_json);
	const contentFlags: ContentFlags = JSON.parse(row.flags_json);
	return {
		rawIndex: row.raw_idx,
		summary: row.summary,
		terms,
		contentFlags,
		model: row.model,
		generation: row.generation,
		promptHash: row.prompt_hash,
	};
}

// Separates the text column and the detail_json fields from a Translation.
function splitTranslation(t: Translation) {
	switch (t.status) {
		case "done":
		case "flagged":
			return {
				text: t.text,
				detail: { findings: t.findings, prefixHash: t.prefixHash } satisfies DoneDetail,
			};
		case "refused":
			return {
				text: null,
				detail: {
					refusedBy: t.refusedBy,
					unasked: t.unasked,
					detail: t.detail,
				} satisfies RefusedDetail,
			};
		case "blocked":
			return { text: null, detail: { reason: t.reason } satisfies BlockedDetail };
	}
}

// Rebuilds a Translation, with its row id, from its row. detail_json was written by splitTranslation.
function toTranslation(row: TranslationRow): SavedTranslation {
	const usage: Usage = JSON.parse(row.usage_json);
	const requested: ModelChoice = JSON.parse(row.requested_json);
	const base = {
		id: row.id,
		rawIndex: row.raw_idx,
		purpose: row.purpose,
		runId: row.run_id,
		engine: row.engine,
		model: row.model,
		requested,
		attempts: row.attempts,
		usage,
		costUsd: row.cost_usd,
		costIsEstimate: row.cost_is_estimate === 1,
		createdAt: row.created_at,
		generation: row.generation,
	};
	switch (row.status) {
		case "done":
		case "flagged": {
			const { findings, prefixHash }: DoneDetail = JSON.parse(row.detail_json);
			return {
				...base,
				status: row.status,
				text: row.text ?? "",
				findings,
				prefixHash,
				promptHash: row.prompt_hash,
			};
		}
		case "refused": {
			const { refusedBy, unasked, detail }: RefusedDetail = JSON.parse(row.detail_json);
			return { ...base, status: row.status, refusedBy, unasked: unasked ?? [], detail };
		}
		case "blocked": {
			const detail: BlockedDetail = JSON.parse(row.detail_json);
			return { ...base, status: row.status, ...detail };
		}
	}
}
