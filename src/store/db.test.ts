import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store } from "../core/store.ts";
import {
	type Chapter,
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
} as const;

function done(): Translation & { status: "done" } {
	return {
		...base,
		runId,
		status: "done",
		text: "# One\n\nHello.",
		findings: [],
		prefixHash: "h1",
		basis: [{ from: 1, to: 1 }],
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
			basis: null,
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
	store.setMeta("holdout_raw_from", "3");
	const notes = { summary: "s", terms: [], model: "claude-haiku-5-5", basis: [] };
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
	expect(store.getMeta("learn:terms:1")).toBeNull();
	expect(store.getMeta("holdout_raw_from")).toBe("3");
	expect(store.spendByPurpose()).toEqual([
		expect.objectContaining({ purpose: "translate", calls: 3 }),
	]);

	// A changed human chapter invalidates the alignment but no raw chapter's rows.
	store.saveAlignment([{ ...group, method: "auto" }]);
	store.replaceChapters("human", [hashed(1, "y", "human")]);
	expect(store.getAlignment()).toEqual([]);
	expect(store.listTranslations("translate")).toHaveLength(1);
	// ...and drops the recorded split, so learn rebuilds the human glossary entries.
	expect(store.getMeta("holdout_raw_from")).toBeNull();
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
			basis: [],
		});
	}
	expect(store.getNotes(2)?.terms[0]?.rendering).toBe("Cheolsu");
	expect(store.getNotes(9)).toBeNull();
	expect(store.listNotes({ from: 2, to: 3 }).map((n) => n.rawIndex)).toEqual([2, 3]);
	expect(store.listNotes()).toHaveLength(3);
});

test("a translation of each status round-trips deep-equal", () => {
	for (const t of translations()) {
		store.saveTranslation(t, [ledger({ rawIndex: t.rawIndex })]);
		expect(store.currentTranslation(t.rawIndex, t.purpose)).toEqual(t);
	}
	expect(store.listTranslations("translate").map((t) => t.status)).toEqual([
		"done",
		"flagged",
		"refused",
		"blocked",
	]);
});

test("a second save becomes current, keeps the first, and purposes stay separate", () => {
	const first = done();
	store.saveTranslation(first, []);
	const evalRow: Translation = { ...first, purpose: "eval", costUsd: 0.07 };
	store.saveTranslation(evalRow, []);
	const second: Translation = { ...first, text: "# One\n\nHello again.", attempts: 2 };
	store.saveTranslation(second, []);

	expect(store.currentTranslation(1, "translate")).toEqual(second);
	expect(store.currentTranslation(1, "eval")).toEqual(evalRow);
	expect(store.listTranslations("translate")).toHaveLength(1);
	expect(store.listTranslations("eval")).toHaveLength(1);
	expect(store.currentTranslation(2, "translate")).toBeNull();
});

test("saveTranslation is atomic: a bad ledger entry leaves no translation behind", () => {
	const first = done();
	store.saveTranslation(first, [ledger()]);
	const replacement: Translation = { ...first, text: "replacement" };
	// NaN binds as NULL, which violates ledger.output NOT NULL.
	const bad = ledger({ usage: { ...usage, output: Number.NaN } });
	expect(() => store.saveTranslation(replacement, [ledger(), bad])).toThrow();

	expect(store.currentTranslation(1, "translate")).toEqual(first);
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
	expect(store.getMeta("schema_version")).toBe("2");
	expect(store.getMeta("missing")).toBeNull();
	store.setMeta("holdout_raw_from", "301");
	store.setMeta("holdout_raw_from", "302");
	expect(store.getMeta("holdout_raw_from")).toBe("302");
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
		again.setMeta("schema_version", "3");
		again.close();
		expect(() => openStore(path)).toThrow(/schema version 3/);
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});

test("a schema 1 database is upgraded on open, and its notes read back with no basis", () => {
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
		expect(upgraded.getMeta("schema_version")).toBe("2");
		expect(upgraded.getNotes(1)).toMatchObject({ summary: "Old summary.", basis: null });
		const basis = [{ from: 1, to: 2 }];
		const notes = upgraded.getNotes(1);
		if (!notes) throw new Error("no notes");
		upgraded.saveNotes({ ...notes, rawIndex: 2, basis });
		expect(upgraded.getNotes(2)?.basis).toEqual(basis);
		upgraded.close();
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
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
		expect(opened.getMeta("schema_version")).toBe("2");
		opened.close();
		await exited;
	});

	test("an up-to-date database opens and reads at once", async () => {
		const path = join(dir, "tsuzuki.db");
		openStore(path).close();
		const { exited } = await holdWriteLock(path);
		const started = Date.now();
		const opened = openStore(path);
		expect(opened.getMeta("schema_version")).toBe("2");
		opened.close();
		expect(Date.now() - started).toBeLessThan(400);
		await exited;
	});
});
