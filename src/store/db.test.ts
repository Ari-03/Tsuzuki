import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store } from "../core/store.ts";
import {
	type AlignmentGroup,
	type Chapter,
	type ChapterNotes,
	type ContentFlags,
	type LedgerEntry,
	type Translation,
	type Usage,
	ZERO_USAGE,
} from "../core/types.ts";
import { openStore } from "./index.ts";

let store: Store;
let runId: number;
beforeEach(() => {
	store = openStore(":memory:");
	runId = store.startRun("translate");
});
afterEach(() => store.close());

const usage: Usage = { ...ZERO_USAGE, inputUncached: 1200, cacheRead: 8000, output: 3000 };

function chapter(index: number, text: string, side: Chapter["side"] = "raw"): Chapter {
	return { side, index, title: `第${index}章`, text, sourceRef: `${index}.txt`, sha256: "ab" };
}

function ledger(overrides: Partial<LedgerEntry> = {}): LedgerEntry {
	return {
		runId,
		at: "2026-12-03T00:00:00.000Z",
		purpose: "translate",
		rawIndex: 1,
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		usage,
		costUsd: 0.04,
		costIsEstimate: false,
		outcome: "ok",
		...overrides,
	};
}

const base = {
	rawIndex: 1,
	purpose: "translate",
	engine: "claude-api",
	model: "claude-sonnet-5-5",
	requested: {
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		effort: "high",
		thinking: "adaptive",
	},
	attempts: 1,
	usage,
	costUsd: 0.04,
	costIsEstimate: false,
	createdAt: "2026-12-03T00:00:00.000Z",
	generation: 1,
} as const;

function done(): Translation & { status: "done" } {
	return {
		...base,
		runId,
		status: "done",
		text: "# One\n\nHello.",
		findings: [],
		prefixHash: "h1",
		promptHash: "p1",
	};
}

function translations(): Translation[] {
	return [
		done(),
		{
			...base,
			runId,
			rawIndex: 2,
			status: "flagged",
			text: "# Two\n\n王明 left.",
			prefixHash: "h1",
			promptHash: null,
			findings: [
				{ severity: "flag", check: "leftover-cjk", samples: ["王明"] },
				{ severity: "warn", check: "glossary-missing", source: "李", expected: "Li" },
				{ severity: "flag", check: "length-ratio", ratio: 0.2, min: 1.5, max: 5.4 },
			],
		},
		{
			...base,
			runId,
			rawIndex: 3,
			status: "refused",
			engine: "openai-api",
			model: "gpt-6.2-sol",
			requested: { ...base.requested, effort: "low", thinking: "off" },
			attempts: 2,
			refusedBy: ["claude-api", "openai-api"],
			unasked: [],
			detail: "both engines refused",
		},
		{
			...base,
			runId,
			rawIndex: 4,
			status: "blocked",
			attempts: 0,
			costUsd: 0,
			usage: ZERO_USAGE,
			reason: "minors-in-sexual-content",
		},
	];
}

test("chapters round-trip for zh, ko and ja, with char counts and ranges", () => {
	const raw = [
		chapter(1, "王明走进了房间。\n\n他笑了。"),
		chapter(2, "철수가 웃었다.\n\n영희는 울었다."),
		chapter(3, "強敵[とも]が来た。\n\nアルバートは逃げた。"),
	];
	store.replaceChapters("raw", raw);
	store.replaceChapters("human", [chapter(1, "Wang Ming walked in.", "human")]);

	expect(store.chapterCount("raw")).toBe(3);
	expect(store.chapterCount("human")).toBe(1);
	for (const c of raw) expect(store.getChapter("raw", c.index)).toEqual(c);
	expect(store.getChapter("raw", 9)).toBeNull();

	const infos = store.listChapters("raw", { from: 2, to: 3 });
	expect(infos.map((i) => i.index)).toEqual([2, 3]);
	expect(infos[1]).toEqual({
		side: "raw",
		index: 3,
		title: "第3章",
		sourceRef: "3.txt",
		sha256: "ab",
		charCount: Array.from("強敵[とも]が来た。\n\nアルバートは逃げた。").length,
	});

	// Replacing a side drops its old chapters and leaves the other side alone.
	store.replaceChapters("raw", [chapter(1, "新")]);
	expect(store.chapterCount("raw")).toBe(1);
	expect(store.chapterCount("human")).toBe(1);
});

test("reimport invalidates what was derived from changed or removed chapters only", () => {
	const hashed = (index: number, sha256: string, side: Chapter["side"] = "raw") => ({
		...chapter(index, `text ${sha256}`, side),
		sha256,
	});
	store.replaceChapters("raw", [hashed(1, "a"), hashed(2, "b"), hashed(3, "c")]);
	store.replaceChapters("human", [hashed(1, "x", "human")]);
	const group = { raw: { from: 1, to: 1 }, human: { from: 1, to: 1 }, confidence: 0.9 } as const;
	store.saveAlignment([{ ...group, method: "auto" }]);
	store.setMeta("learn:terms:1", "[]");
	store.setHoldout(3);
	const notes = {
		summary: "s",
		terms: [],
		model: "claude-haiku-5-5",
		generation: 1,
		promptHash: null,
	};
	const flags = {
		sexualContent: "none",
		minorsInSexualContent: false,
		checkRefused: false,
	} as const;
	for (const rawIndex of [1, 2, 3]) {
		store.saveNotes({ ...notes, rawIndex, contentFlags: flags });
		store.saveTranslation({ ...done(), rawIndex }, [ledger({ rawIndex })]);
		store.saveTranslation({ ...done(), rawIndex, purpose: "eval" }, []);
	}

	// Same hashes plus a new chapter: nothing is invalidated.
	store.replaceChapters("raw", [hashed(1, "a"), hashed(2, "b"), hashed(3, "c"), hashed(4, "d")]);
	expect(store.getAlignment()).toHaveLength(1);
	expect(store.listTranslations("translate")).toHaveLength(3);

	// Chapter 2 changed and chapter 3 is gone.
	store.replaceChapters("raw", [hashed(1, "a"), hashed(2, "B")]);
	expect(store.listNotes().map((n) => n.rawIndex)).toEqual([1]);
	expect(store.listTranslations("translate").map((t) => t.rawIndex)).toEqual([1]);
	expect(store.listTranslations("eval").map((t) => t.rawIndex)).toEqual([1]);
	expect(store.getAlignment()).toEqual([]);
	// Meta is left alone: the raised generation makes what was derived stale instead.
	expect(store.getMeta("learn:terms:1")).toBe("[]");
	expect(store.getMeta("holdout_raw_from")).toBe("3");
	expect(store.spendByPurpose()).toEqual([
		expect.objectContaining({ purpose: "translate", calls: 3 }),
	]);

	// A changed human chapter invalidates the alignment but no raw chapter's rows.
	store.saveAlignment([{ ...group, method: "auto" }]);
	store.replaceChapters("human", [hashed(1, "y", "human")]);
	expect(store.getAlignment()).toEqual([]);
	expect(store.listTranslations("translate")).toHaveLength(1);
	expect(store.getMeta("holdout_raw_from")).toBe("3");
});

test("alignment round-trips in order, including a null side", () => {
	const groups = [
		{ raw: { from: 1, to: 1 }, human: { from: 1, to: 2 }, confidence: 0.9, method: "auto" },
		{ raw: null, human: { from: 3, to: 3 }, confidence: 0.4, method: "manual" },
		{ raw: { from: 2, to: 3 }, human: null, confidence: 0.7, method: "verified" },
	] as const;
	store.saveAlignment([...groups]);
	expect(store.getAlignment()).toEqual([...groups]);
	store.saveAlignment([groups[0]]);
	expect(store.getAlignment()).toHaveLength(1);
});

test("notes round-trip and list by range", () => {
	for (const rawIndex of [1, 2, 3]) {
		store.saveNotes({
			rawIndex,
			summary: `Summary ${rawIndex}`,
			terms: [
				{
					source: "철수",
					rendering: "Cheolsu",
					type: "character",
					gender: "male",
					aliases: ["철수씨"],
				},
			],
			contentFlags: { sexualContent: "none", minorsInSexualContent: false, checkRefused: false },
			model: "claude-haiku-5-5",
			generation: rawIndex === 3 ? null : 1,
			promptHash: rawIndex === 3 ? null : `hash ${rawIndex}`,
		});
	}
	expect(store.getNotes(2)?.terms[0]?.rendering).toBe("Cheolsu");
	expect(store.getNotes(2)).toMatchObject({ generation: 1, promptHash: "hash 2" });
	expect(store.getNotes(3)).toMatchObject({ generation: null, promptHash: null });
	expect(store.getNotes(9)).toBeNull();
	expect(store.listNotes({ from: 2, to: 3 }).map((n) => n.rawIndex)).toEqual([2, 3]);
	expect(store.listNotes()).toHaveLength(3);
});

test("a translation of each status round-trips deep-equal", () => {
	for (const t of translations()) {
		store.saveTranslation(t, [ledger({ rawIndex: t.rawIndex })]);
		expect(store.latestTranslation(t.rawIndex, t.purpose)).toEqual({
			...t,
			id: expect.any(Number),
		});
	}
	expect(store.listTranslations("translate").map((t) => t.status)).toEqual([
		"done",
		"flagged",
		"refused",
		"blocked",
	]);
});

test("a refused row keeps the engines it never asked, and one saved before them reads as none", () => {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-db-"));
	try {
		const path = join(dir, "tsuzuki.db");
		const file = openStore(path);
		const refused: Translation = {
			...base,
			runId: file.startRun("translate"),
			rawIndex: 5,
			status: "refused",
			refusedBy: ["claude-api"],
			unasked: ["openai-api"],
			detail: "declined",
		};
		file.saveTranslation(refused, []);
		expect(file.latestTranslation(5, "translate")).toMatchObject({ unasked: ["openai-api"] });
		file.close();
		const raw = new Database(path);
		raw.run("UPDATE translations SET detail_json = json_remove(detail_json, '$.unasked')");
		raw.close();
		const again = openStore(path);
		expect(again.latestTranslation(5, "translate")).toMatchObject({ unasked: [] });
		again.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a second save becomes current, keeps the first, and purposes stay separate", () => {
	const first = done();
	store.saveTranslation(first, []);
	const evalRow: Translation = { ...first, purpose: "eval", costUsd: 0.07 };
	store.saveTranslation(evalRow, []);
	const second: Translation = { ...first, text: "# One\n\nHello again.", attempts: 2 };
	store.saveTranslation(second, []);

	expect(store.latestTranslation(1, "translate")).toEqual({ ...second, id: expect.any(Number) });
	expect(store.latestTranslation(1, "eval")).toEqual({ ...evalRow, id: expect.any(Number) });
	expect(store.listTranslations("translate")).toHaveLength(1);
	expect(store.listTranslations("eval")).toHaveLength(1);
	expect(store.latestTranslation(2, "translate")).toBeNull();
});

test("saveTranslation is atomic: a bad ledger entry leaves no translation behind", () => {
	const first = done();
	store.saveTranslation(first, [ledger()]);
	const replacement: Translation = { ...first, text: "replacement" };
	// NaN binds as NULL, which violates ledger.output NOT NULL.
	const bad = ledger({ usage: { ...usage, output: Number.NaN } });
	expect(() => store.saveTranslation(replacement, [ledger(), bad])).toThrow();

	expect(store.latestTranslation(1, "translate")).toEqual({ ...first, id: expect.any(Number) });
	expect(store.spendByPurpose()).toEqual([
		expect.objectContaining({ purpose: "translate", calls: 1 }),
	]);
});

test("spend totals match the ledger and flag estimates", () => {
	store.addLedger([
		ledger({ costUsd: 0.1 }),
		ledger({ costUsd: 0.2 }),
		ledger({ purpose: "prepass", model: "claude-haiku-5-5", costUsd: 0.01 }),
		ledger({ purpose: "prepass", model: "claude-haiku-5-5", costUsd: 0.02, costIsEstimate: true }),
	]);
	expect(store.totalSpendUsd()).toBeCloseTo(0.33, 10);
	const rows = store.spendByPurpose();
	expect(rows).toHaveLength(2);
	expect(rows.find((r) => r.purpose === "translate")).toMatchObject({
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		calls: 2,
		hasEstimate: false,
	});
	expect(rows.find((r) => r.purpose === "translate")?.costUsd).toBeCloseTo(0.3, 10);
	expect(rows.find((r) => r.purpose === "prepass")).toMatchObject({ calls: 2, hasEstimate: true });
});

test("an empty store reports zero spend", () => {
	expect(store.totalSpendUsd()).toBe(0);
	expect(store.spendByPurpose()).toEqual([]);
});

test("runs and meta", () => {
	const second = store.startRun("eval");
	store.endRun(runId, "finished");
	const runs = store.listRuns();
	expect(runs.map((r) => [r.id, r.command, r.outcome])).toEqual([
		[runId, "translate", "finished"],
		[second, "eval", null],
	]);
	expect(runs[0]?.endedAt).toBeString();
	expect(store.getMeta("schema_version")).toBe("7");
	expect(store.getMeta("missing")).toBeNull();
	store.setMeta("learn:reply:x", "301");
	store.setMeta("learn:reply:x", "302");
	expect(store.getMeta("learn:reply:x")).toBe("302");
});

test("a database file uses WAL, reopens with its data, and a newer schema is refused", () => {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-db-"));
	try {
		const path = join(dir, "tsuzuki.db");
		const first = openStore(path);
		first.setMeta("k", "v");
		first.close();
		const raw = new Database(path);
		expect(raw.query("PRAGMA journal_mode").get()).toEqual({ journal_mode: "wal" });
		raw.close();

		const again = openStore(path);
		expect(again.getMeta("k")).toBe("v");
		again.setMeta("schema_version", "8");
		again.close();
		expect(() => openStore(path)).toThrow(/schema version 8/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("managed files are recorded, replaced by path, listed and forgotten", () => {
	const store = openStore(":memory:");
	const chapter = {
		path: "out/chapters/0007.md",
		kind: "chapter",
		runId: null,
		rawIndex: 7,
		sha256: "hash-7",
	} as const;
	const side = {
		path: "eval/3/0009.md",
		kind: "eval-side",
		runId: 3,
		rawIndex: 9,
		sha256: null,
	} as const;
	store.recordFile(chapter);
	store.recordFile(side);
	store.recordFile({ ...chapter, rawIndex: 8 });
	expect(store.managedFiles()).toEqual([side, { ...chapter, rawIndex: 8 }]);
	store.forgetFile(side.path);
	store.forgetFile("not/recorded.md");
	expect(store.managedFiles()).toEqual([{ ...chapter, rawIndex: 8 }]);
	store.close();
});

test("a schema 5 database upgrades to 7 with no file recorded, and an open with upgrade off refuses it", () => {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-db-"));
	try {
		const path = join(dir, "tsuzuki.db");
		openStore(path).close();
		const old = new Database(path);
		old.run("DROP TABLE managed_files");
		old.run("UPDATE meta SET value = '5' WHERE key = 'schema_version'");
		old.close();

		expect(() => openStore(path, { upgrade: false })).toThrow(/older Tsuzuki/);
		expect(() => openStore(join(dir, "missing.db"), { upgrade: false })).toThrow(/older Tsuzuki/);
		expect(existsSync(join(dir, "missing.db"))).toBe(false);
		const upgraded = openStore(path);
		expect(upgraded.getMeta("schema_version")).toBe("7");
		expect(upgraded.managedFiles()).toEqual([]);
		upgraded.close();
		openStore(path, { upgrade: false }).close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a schema 6 database upgrades to 7 keeping its records, each without a hash", () => {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-db-"));
	try {
		const path = join(dir, "tsuzuki.db");
		openStore(path).close();
		const old = new Database(path);
		old.run("ALTER TABLE managed_files DROP COLUMN sha256");
		old.run("INSERT INTO managed_files VALUES ('out/chapters/0007.md', 'chapter', NULL, 7)");
		old.run("UPDATE meta SET value = '6' WHERE key = 'schema_version'");
		old.close();

		const upgraded = openStore(path);
		expect(upgraded.getMeta("schema_version")).toBe("7");
		expect(upgraded.managedFiles()).toEqual([
			{ path: "out/chapters/0007.md", kind: "chapter", runId: null, rawIndex: 7, sha256: null },
		]);
		upgraded.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a schema 1 database is upgraded on open, and its notes read back unstamped", () => {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-db-"));
	try {
		const path = join(dir, "tsuzuki.db");
		const old = new Database(path);
		old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
		old.run("INSERT INTO meta (key, value) VALUES ('schema_version', '1')");
		old.run(`CREATE TABLE chapter_notes (
		  raw_idx INTEGER PRIMARY KEY, summary TEXT NOT NULL,
		  terms_json TEXT NOT NULL, flags_json TEXT NOT NULL,
		  model TEXT NOT NULL, created_at TEXT NOT NULL)`);
		const flags = { sexualContent: "none", minorsInSexualContent: false, checkRefused: false };
		old.run(
			"INSERT INTO chapter_notes VALUES (1, 'Old summary.', '[]', ?, 'claude-haiku-5-5', 'then')",
			[JSON.stringify(flags)],
		);
		old.close();

		const upgraded = openStore(path);
		expect(upgraded.getMeta("schema_version")).toBe("7");
		expect(upgraded.getNotes(1)).toMatchObject({
			summary: "Old summary.",
			generation: null,
			promptHash: null,
		});
		const notes = upgraded.getNotes(1);
		if (!notes) throw new Error("no notes");
		upgraded.saveNotes({ ...notes, rawIndex: 2, generation: 1, promptHash: "h" });
		expect(upgraded.getNotes(2)).toMatchObject({ generation: 1, promptHash: "h" });
		upgraded.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

describe("clearance generation", () => {
	const flags = (overrides: Partial<ContentFlags> = {}): ContentFlags => ({
		sexualContent: "none",
		minorsInSexualContent: false,
		checkRefused: false,
		...overrides,
	});
	const notes = (rawIndex: number, contentFlags = flags()): ChapterNotes => ({
		rawIndex,
		summary: `Summary ${rawIndex}`,
		terms: [],
		contentFlags,
		model: "claude-haiku-5-5",
		generation: 1,
		promptHash: null,
	});
	const group = (raw: number, human: number, method: AlignmentGroup["method"] = "auto") => ({
		raw: { from: raw, to: raw },
		human: { from: human, to: human },
		confidence: 0.9,
		method,
	});
	// Asserts that `write` raises the counter by exactly one and records `reason`.
	const raises = (write: () => void, reason: string) => {
		const before = store.clearance();
		write();
		expect(store.clearance()).toBe(before + 1);
		expect(store.clearanceReason()).toBe(reason);
	};
	const keeps = (write: () => void) => {
		const before = store.clearance();
		write();
		expect(store.clearance()).toBe(before);
	};

	test("a fresh store starts at generation 1 with no reason", () => {
		expect(store.clearance()).toBe(1);
		expect(store.clearanceReason()).toBeNull();
	});

	test("each of the four events raises the counter by one and records why", () => {
		store.saveNotes(notes(5));
		raises(
			() => store.saveNotes(notes(5, flags({ minorsInSexualContent: true }))),
			"raw chapter 5 was flagged for sexual content involving minors",
		);
		store.saveNotes(notes(6));
		raises(
			() => store.saveNotes(notes(6, flags({ checkRefused: true }))),
			"the content check of raw chapter 6 was refused",
		);

		store.replaceChapters("raw", [chapter(1, "一")]);
		raises(
			() => store.replaceChapters("raw", [{ ...chapter(1, "二"), sha256: "changed" }]),
			"raw chapters were reimported with changed text",
		);
		store.replaceChapters("human", [chapter(1, "One", "human")]);
		raises(
			() => store.replaceChapters("human", []),
			"human chapters were reimported with changed text",
		);

		store.saveAlignment([group(1, 1)]);
		raises(() => store.saveAlignment([group(1, 2)]), "the alignment changed");

		store.setHoldout(9);
		raises(() => store.setHoldout(8), "the holdout changed");
		expect(store.getMeta("holdout_raw_from")).toBe("8");
	});

	test("writes that cannot make derived data wrong leave the counter alone", () => {
		keeps(() => store.saveNotes(notes(1, flags({ minorsInSexualContent: true }))));
		keeps(() => store.saveNotes(notes(2)));
		keeps(() => store.saveNotes(notes(1, flags({ minorsInSexualContent: true }))));
		keeps(() => store.saveNotes(notes(2)));
		store.saveAlignment([group(1, 1)]);
		keeps(() => store.saveAlignment([{ ...group(1, 1, "verified"), confidence: 0.95 }]));
		keeps(() => store.replaceChapters("raw", [chapter(1, "一")]));
		keeps(() =>
			store.replaceChapters("raw", [chapter(1, "一"), { ...chapter(2, "二"), sha256: "cd" }]),
		);
		keeps(() => store.setHoldout(9));
		keeps(() => store.setHoldout(9));
	});

	test("a reimport that changes only a raw chapter's title raises the counter and drops its notes", () => {
		store.replaceChapters("raw", [chapter(1, "一")]);
		store.saveNotes(notes(1));
		raises(
			() => store.replaceChapters("raw", [{ ...chapter(1, "一"), title: "New title" }]),
			"raw chapters were reimported with changed text",
		);
		expect(store.getNotes(1)).toBeNull();
	});

	test("a blocked raw text gets its flags back when a later import brings it back", () => {
		const text = (index: number, sha256: string) => ({ ...chapter(index, sha256), sha256 });
		store.replaceChapters("raw", [text(1, "a"), text(2, "b")]);
		store.saveNotes(notes(1));
		store.saveNotes(notes(1, flags({ minorsInSexualContent: true })));
		store.saveNotes(notes(2, flags({ checkRefused: true })));
		store.replaceChapters("raw", [text(1, "a2")]);
		expect(store.getNotes(1)).toBeNull();
		expect(store.getNotes(2)).toBeNull();

		store.replaceChapters("raw", [text(1, "a"), text(2, "x"), text(3, "b")]);
		expect(store.getNotes(1)?.contentFlags.minorsInSexualContent).toBe(true);
		expect(store.getNotes(2)).toBeNull();
		expect(store.getNotes(3)?.contentFlags.checkRefused).toBe(true);
		expect(() => store.saveNotes(notes(1))).toThrow(/blocked/);
	});

	test("clean notes never replace flagged or refused ones", () => {
		const blocked = [
			notes(1, flags({ minorsInSexualContent: true })),
			notes(2, flags({ checkRefused: true })),
		];
		for (const saved of blocked) {
			store.saveNotes(saved);
			const before = store.getNotes(saved.rawIndex);
			expect(() => store.saveNotes(notes(saved.rawIndex))).toThrow(/blocked/);
			expect(store.getNotes(saved.rawIndex)).toEqual(before);
		}
		expect(store.clearance()).toBe(1);
	});

	test("setMeta refuses the keys only the store writes", () => {
		for (const key of ["clearance_generation", "clearance_reason", "holdout_raw_from"]) {
			expect(() => store.setMeta(key, "7")).toThrow(/only by the store/);
		}
		expect(store.clearance()).toBe(1);
		expect(store.getMeta("holdout_raw_from")).toBeNull();
	});

	test("a schema 2 database opens as schema 7 with every stamp NULL and its flags intact", () => {
		const dir = mkdtempSync(join(tmpdir(), "tsuzuki-db-"));
		try {
			const path = join(dir, "tsuzuki.db");
			const old = new Database(path);
			old.run("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
			old.run(`CREATE TABLE chapter_notes (
			  raw_idx INTEGER PRIMARY KEY, summary TEXT NOT NULL,
			  terms_json TEXT NOT NULL, flags_json TEXT NOT NULL,
			  model TEXT NOT NULL, created_at TEXT NOT NULL, basis_json TEXT)`);
			old.run(`CREATE TABLE runs (
			  id INTEGER PRIMARY KEY AUTOINCREMENT, command TEXT NOT NULL,
			  started_at TEXT NOT NULL, ended_at TEXT, outcome TEXT)`);
			old.run(`CREATE TABLE translations (
			  id INTEGER PRIMARY KEY AUTOINCREMENT,
			  raw_idx INTEGER NOT NULL, purpose TEXT NOT NULL,
			  is_current INTEGER NOT NULL, run_id INTEGER NOT NULL REFERENCES runs(id),
			  status TEXT NOT NULL,
			  engine TEXT NOT NULL, model TEXT NOT NULL, requested_json TEXT NOT NULL,
			  attempts INTEGER NOT NULL,
			  text TEXT,
			  detail_json TEXT NOT NULL,
			  usage_json TEXT NOT NULL, cost_usd REAL NOT NULL, cost_is_estimate INTEGER NOT NULL,
			  created_at TEXT NOT NULL)`);
			const meta = {
				schema_version: "2",
				"learn:terms:1": "[]",
				"learn:reply:x": "{}",
				learned_generation: "1",
			};
			for (const [key, value] of Object.entries(meta)) {
				old.run("INSERT INTO meta VALUES (?, ?)", [key, value]);
			}
			const insertNotes = old.prepare(
				"INSERT INTO chapter_notes VALUES (?, 'Old.', '[]', ?, 'claude-haiku-5-5', 'then', '[{\"from\":1,\"to\":1}]')",
			);
			insertNotes.run(1, JSON.stringify(flags()));
			insertNotes.run(2, JSON.stringify(flags({ minorsInSexualContent: true })));
			old.run("INSERT INTO runs (command, started_at) VALUES ('translate', 'then')");
			old.run(
				`INSERT INTO translations (raw_idx, purpose, is_current, run_id, status, engine, model,
				   requested_json, attempts, text, detail_json, usage_json, cost_usd, cost_is_estimate, created_at)
				 VALUES (1, 'translate', 1, 1, 'done', 'claude-api', 'claude-sonnet-5-5', ?, 1, '# One', ?, ?, 0.04, 0, 'then')`,
				[
					JSON.stringify(base.requested),
					JSON.stringify({ findings: [], prefixHash: "h1", basis: [{ from: 1, to: 1 }] }),
					JSON.stringify(usage),
				],
			);
			old.close();

			const upgraded = openStore(path);
			expect(upgraded.getMeta("schema_version")).toBe("7");
			expect(upgraded.clearance()).toBe(1);
			expect(upgraded.clearanceReason()).toBe(
				"this novel folder was last used by an older Tsuzuki",
			);
			expect(upgraded.getNotes(1)).toMatchObject({ generation: null, promptHash: null });
			expect(upgraded.getNotes(2)?.contentFlags.minorsInSexualContent).toBe(true);
			expect(upgraded.getNotes(2)).not.toHaveProperty("basis");
			const row = upgraded.latestTranslation(1, "translate");
			expect(row).toMatchObject({ status: "done", generation: null, prefixHash: "h1" });
			expect(row).not.toHaveProperty("basis");
			expect(upgraded.getMeta("learn:terms:1")).toBeNull();
			expect(upgraded.getMeta("learn:reply:x")).toBe("{}");
			expect(upgraded.getMeta("learned_generation")).toBeNull();
			upgraded.close();

			const columns = new Database(path)
				.query<{ name: string }, []>("PRAGMA table_info(chapter_notes)")
				.all()
				.map((c) => c.name);
			expect(columns).toContain("generation");
			expect(columns).not.toContain("basis_json");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

/** Starts a process that holds `path`'s write lock for 500 ms; resolves once it has it.
 * The exit promise is wrapped so awaiting the result does not wait for the exit. */
async function holdWriteLock(path: string) {
	const holder = Bun.spawn(
		[
			process.execPath,
			"-e",
			`const { Database } = require("bun:sqlite");
			const db = new Database(${JSON.stringify(path)});
			db.run("PRAGMA journal_mode = WAL");
			db.run("BEGIN IMMEDIATE");
			console.log("locked");
			setTimeout(() => { db.run("COMMIT"); db.close(); }, 500);`,
		],
		{ stdout: "pipe" },
	);
	const first = await holder.stdout.getReader().read();
	expect(new TextDecoder().decode(first.value)).toContain("locked");
	return { exited: holder.exited };
}

describe("while another process writes", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tsuzuki-busy-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("creating the schema waits for the lock instead of failing with database is locked", async () => {
		const path = join(dir, "tsuzuki.db");
		const { exited } = await holdWriteLock(path);
		const opened = openStore(path);
		expect(opened.getMeta("schema_version")).toBe("7");
		opened.close();
		await exited;
	});

	test("an up-to-date database opens and reads at once", async () => {
		const path = join(dir, "tsuzuki.db");
		openStore(path).close();
		const { exited } = await holdWriteLock(path);
		const started = Date.now();
		const opened = openStore(path);
		expect(opened.getMeta("schema_version")).toBe("7");
		opened.close();
		expect(Date.now() - started).toBeLessThan(400);
		await exited;
	});
});

describe("snapshot", () => {
	let dir: string;
	beforeEach(() => {
		dir = mkdtempSync(join(tmpdir(), "tsuzuki-snapshot-"));
	});
	afterEach(() => rmSync(dir, { recursive: true, force: true }));

	test("every read inside sees one state, though another connection commits between them", () => {
		const path = join(dir, "tsuzuki.db");
		const reader = openStore(path);
		const writer = openStore(path);
		writer.setMeta("probe", "before");
		const seen = reader.snapshot(() => {
			const first = reader.getMeta("probe");
			writer.setMeta("probe", "after");
			return [first, reader.getMeta("probe")];
		});
		expect(seen).toEqual(["before", "before"]);
		expect(reader.getMeta("probe")).toBe("after");
		reader.close();
		writer.close();
	});

	test("inside a transaction of its own store it runs as part of it", () => {
		const store = openStore(":memory:");
		store.replaceChapters("raw", [
			{ side: "raw", index: 1, title: "t", text: "x", sourceRef: "1.txt", sha256: "a" },
		]);
		expect(store.snapshot(() => store.snapshot(() => store.chapterCount("raw")))).toBe(1);
		store.close();
	});
});
