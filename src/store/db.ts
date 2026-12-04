// The SQLite store of one novel (bun:sqlite). Schema: docs/ARCHITECTURE.md section 3.

import { Database } from "bun:sqlite";
import type { RunRecord, SpendRow, Store, TranslationInfo } from "../core/store.ts";
import type {
	AlignmentGroup,
	Basis,
	Chapter,
	ChapterInfo,
	ChapterNotes,
	ChapterRange,
	ContentFlags,
	EngineId,
	LedgerEntry,
	ModelChoice,
	Purpose,
	QcFinding,
	Side,
	Term,
	Translation,
	TranslationStatus,
	Usage,
} from "../core/types.ts";

/**
 * Schema version this code writes. A database with a newer one is refused; an
 * older one is upgraded on open. 2 added `chapter_notes.basis_json`.
 */
export const SCHEMA_VERSION = 2;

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
  model TEXT NOT NULL, created_at TEXT NOT NULL, basis_json TEXT);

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
  created_at TEXT NOT NULL);
CREATE UNIQUE INDEX IF NOT EXISTS translations_current
  ON translations (raw_idx, purpose) WHERE is_current = 1;

CREATE TABLE IF NOT EXISTS ledger (
  id INTEGER PRIMARY KEY AUTOINCREMENT, run_id INTEGER NOT NULL, at TEXT NOT NULL,
  purpose TEXT NOT NULL, raw_idx INTEGER, engine TEXT NOT NULL, model TEXT NOT NULL,
  input_uncached INTEGER NOT NULL, cache_read INTEGER NOT NULL,
  cache_write_short INTEGER NOT NULL, cache_write_long INTEGER NOT NULL,
  output INTEGER NOT NULL, reasoning INTEGER NOT NULL,
  cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL, outcome TEXT NOT NULL);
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
	/** Null for notes saved before schema 2. */
	basis_json: string | null;
};

type TranslationRow = {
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
};

type SpendQueryRow = {
	purpose: Purpose;
	engine: EngineId;
	model: string;
	calls: number;
	cost_usd: number;
	has_estimate: number;
};

type RunRow = {
	id: number;
	command: string;
	started_at: string;
	ended_at: string | null;
	outcome: string | null;
};

// Status-specific fields of each Translation variant, as stored in detail_json.
// Rows saved before the basis was recorded lack it; they read back as null.
type DoneDetail = { findings: QcFinding[]; prefixHash: string; basis?: Basis | null };
type RefusedDetail = { refusedBy: EngineId[]; detail: string };
type BlockedDetail = { reason: Extract<Translation, { status: "blocked" }>["reason"] };

/**
 * Opens (or creates) the database at `path`, which may be ":memory:". Creates
 * the schema on first open, turns on WAL, foreign keys and a 5 s busy timeout, and throws if the
 * file was written by a newer schema version.
 */
export function openStore(path: string): Store {
	const db = new Database(path, { create: true, strict: true });
	try {
		// Wait up to 5 s for another process's write instead of failing with "database is locked".
		db.run("PRAGMA busy_timeout = 5000");
		db.run("PRAGMA journal_mode = WAL");
		db.run("PRAGMA foreign_keys = ON");
		db.run("CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		const found = db
			.query<{ value: string }, Bindings>("SELECT value FROM meta WHERE key = 'schema_version'")
			.get({});
		if (found && Number(found.value) > SCHEMA_VERSION) {
			throw new Error(
				`${path} has schema version ${found.value}; this Tsuzuki understands up to ${SCHEMA_VERSION}. Update Tsuzuki.`,
			);
		}
		// An up-to-date database opens without writing, so status and export never wait on a run
		// (a read transaction that upgrades to a write fails at once, busy timeout or not).
		if (found?.value !== String(SCHEMA_VERSION)) {
			db.transaction(() => {
				db.run(SCHEMA);
				// Schema 1 → 2: notes record their basis. Existing notes keep NULL (not recorded).
				const columns = db.query<{ name: string }, Bindings>("PRAGMA table_info(chapter_notes)");
				if (!columns.all({}).some((c) => c.name === "basis_json")) {
					db.run("ALTER TABLE chapter_notes ADD COLUMN basis_json TEXT");
				}
				db.query<unknown, Bindings>(
					"INSERT OR REPLACE INTO meta (key, value) VALUES ('schema_version', $v)",
				).run({ v: String(SCHEMA_VERSION) });
			})();
		}
	} catch (error) {
		db.close();
		throw error;
	}
	return createStore(db);
}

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

	return {
		close: () => db.close(),

		// Chapters that existed before with another hash, or are gone, invalidate what was
		// derived from them: the alignment and learned terms, and for raw chapters their notes
		// and current translations (older rows and the ledger are kept). A changed human chapter also
		// clears meta holdout_raw_from, so the next learn rebuilds the glossary's human entries
		// (locked ones included) from the new text. New chapters invalidate nothing.
		replaceChapters: db.transaction((side: Side, chapters: Chapter[]) => {
			const incoming = new Map(chapters.map((c) => [c.index, c.sha256]));
			const changed = db
				.query<{ idx: number; sha256: string }, Bindings>(
					"SELECT idx, sha256 FROM chapters WHERE side = $side",
				)
				.all({ side })
				.filter((row) => incoming.get(row.idx) !== row.sha256)
				.map((row) => row.idx);
			if (changed.length > 0) {
				db.run("DELETE FROM alignment");
				db.run("DELETE FROM meta WHERE key LIKE 'learn:terms:%'");
				if (side === "human") db.run("DELETE FROM meta WHERE key = 'holdout_raw_from'");
			}
			if (side === "raw") {
				for (const rawIdx of changed) {
					exec("DELETE FROM chapter_notes WHERE raw_idx = $rawIdx", { rawIdx });
					exec(
						"UPDATE translations SET is_current = 0 WHERE raw_idx = $rawIdx AND is_current = 1",
						{
							rawIdx,
						},
					);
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
		}),

		chapterCount: (side) =>
			db
				.query<{ n: number }, Bindings>("SELECT COUNT(*) AS n FROM chapters WHERE side = $side")
				.get({ side })?.n ?? 0,

		getChapter: (side, index) => {
			const row = db
				.query<ChapterRow, Bindings>("SELECT * FROM chapters WHERE side = $side AND idx = $idx")
				.get({ side, idx: index });
			return row
				? {
						side: row.side,
						index: row.idx,
						title: row.title,
						text: row.text,
						sourceRef: row.source_ref,
						sha256: row.sha256,
					}
				: null;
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

		getAlignment: () =>
			db
				.query<AlignmentRow, Bindings>("SELECT * FROM alignment ORDER BY pos")
				.all({})
				.map((row) => ({
					raw: toRange(row.raw_from, row.raw_to),
					human: toRange(row.human_from, row.human_to),
					confidence: row.confidence,
					method: row.method,
				})),

		saveNotes: (notes) => {
			exec(
				`INSERT OR REPLACE INTO chapter_notes (raw_idx, summary, terms_json, flags_json, model, created_at, basis_json)
				 VALUES ($rawIdx, $summary, $terms, $flags, $model, $createdAt, $basis)`,
				{
					rawIdx: notes.rawIndex,
					summary: notes.summary,
					terms: JSON.stringify(notes.terms),
					flags: JSON.stringify(notes.contentFlags),
					model: notes.model,
					createdAt: now(),
					basis: notes.basis === null ? null : JSON.stringify(notes.basis),
				},
			);
		},

		getNotes: (rawIndex) => {
			const row = db
				.query<NotesRow, Bindings>("SELECT * FROM chapter_notes WHERE raw_idx = $rawIdx")
				.get({ rawIdx: rawIndex });
			return row ? toNotes(row) : null;
		},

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
				   created_at)
				 VALUES ($rawIdx, $purpose, 1, $runId, $status, $engine, $model,
				   $requested, $attempts, $text, $detail, $usage, $costUsd, $costIsEstimate, $createdAt)`,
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
				},
			);
			appendLedger(ledger);
		}),

		currentTranslation: (rawIndex, purpose) => {
			const row = db
				.query<TranslationRow, Bindings>(
					"SELECT * FROM translations WHERE raw_idx = $rawIdx AND purpose = $purpose AND is_current = 1",
				)
				.get({ rawIdx: rawIndex, purpose });
			return row ? toTranslation(row) : null;
		},

		// Current rows only, in chapter order.
		listTranslations: (purpose) =>
			db
				.query<TranslationRow, Bindings>(
					"SELECT * FROM translations WHERE purpose = $purpose AND is_current = 1 ORDER BY raw_idx",
				)
				.all({ purpose })
				.map(
					(row): TranslationInfo => ({
						rawIndex: row.raw_idx,
						purpose: row.purpose,
						status: row.status,
						engine: row.engine,
						model: row.model,
						costUsd: row.cost_usd,
						createdAt: row.created_at,
					}),
				),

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

		getMeta: (key) =>
			db.query<{ value: string }, Bindings>("SELECT value FROM meta WHERE key = $key").get({ key })
				?.value ?? null,

		setMeta: (key, value) => {
			exec("INSERT OR REPLACE INTO meta (key, value) VALUES ($key, $value)", { key, value });
		},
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
	const basis: Basis | null = row.basis_json === null ? null : JSON.parse(row.basis_json);
	return {
		rawIndex: row.raw_idx,
		summary: row.summary,
		terms,
		contentFlags,
		model: row.model,
		basis,
	};
}

// Separates the text column and the detail_json fields from a Translation.
function splitTranslation(t: Translation) {
	switch (t.status) {
		case "done":
		case "flagged":
			return {
				text: t.text,
				detail: {
					findings: t.findings,
					prefixHash: t.prefixHash,
					basis: t.basis,
				} satisfies DoneDetail,
			};
		case "refused":
			return {
				text: null,
				detail: { refusedBy: t.refusedBy, detail: t.detail } satisfies RefusedDetail,
			};
		case "blocked":
			return { text: null, detail: { reason: t.reason } satisfies BlockedDetail };
	}
}

// Rebuilds a Translation from its row. detail_json was written by splitTranslation.
function toTranslation(row: TranslationRow): Translation {
	const usage: Usage = JSON.parse(row.usage_json);
	const requested: ModelChoice = JSON.parse(row.requested_json);
	const base = {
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
	};
	switch (row.status) {
		case "done":
		case "flagged": {
			const detail: DoneDetail = JSON.parse(row.detail_json);
			return {
				...base,
				status: row.status,
				text: row.text ?? "",
				...detail,
				basis: detail.basis ?? null,
			};
		}
		case "refused": {
			const detail: RefusedDetail = JSON.parse(row.detail_json);
			return { ...base, status: row.status, ...detail };
		}
		case "blocked": {
			const detail: BlockedDetail = JSON.parse(row.detail_json);
			return { ...base, status: row.status, ...detail };
		}
	}
}
