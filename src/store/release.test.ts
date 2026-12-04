// Release reads and restamps (ADR 0002): which stored text may be shown, and
// how a stale row comes back without a call.

import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Store } from "../core/store.ts";
import {
	type Chapter,
	type ChapterNotes,
	type ContentFlags,
	type Translation,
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

const chapter = (index: number, side: Chapter["side"] = "raw"): Chapter => ({
	side,
	index,
	title: `${side} title ${index}`,
	text: `${side} text ${index}`,
	sourceRef: `${index}.txt`,
	sha256: `${side}-${index}`,
});

const flags = (overrides: Partial<ContentFlags> = {}): ContentFlags => ({
	sexualContent: "none",
	minorsInSexualContent: false,
	checkRefused: false,
	...overrides,
});

const notes = (rawIndex: number, contentFlags = flags()): ChapterNotes => ({
	rawIndex,
	summary: "",
	terms: [],
	contentFlags,
	model: "claude-haiku-5-5",
	generation: store.clearance(),
	promptHash: null,
});

function row(rawIndex: number, generation: number, promptHash: string | null): Translation {
	return {
		rawIndex,
		purpose: "translate",
		runId,
		engine: "claude-api",
		model: "claude-sonnet-5-5",
		requested: {
			engine: "claude-api",
			model: "claude-sonnet-5-5",
			effort: "medium",
			thinking: "adaptive",
		},
		attempts: 1,
		usage: ZERO_USAGE,
		costUsd: 0.04,
		costIsEstimate: false,
		createdAt: "2026-12-04T00:00:00.000Z",
		generation,
		status: "done",
		text: `# Chapter ${rawIndex}\n\nHello.`,
		findings: [],
		prefixHash: "p",
		promptHash,
	};
}

// Raises the clearance generation to `target` through the store's own writes (an alignment change).
function raiseTo(target: number) {
	let width = 1;
	while (store.clearance() < target) {
		store.saveAlignment([
			{ raw: { from: 1, to: width }, human: null, confidence: 1, method: "manual" },
		]);
		width += 1;
	}
}

describe("releasedTranslation", () => {
	test("a done row at generation 3 with the counter at 4 is stale: not released, still latest", () => {
		store.replaceChapters("raw", [chapter(1), chapter(2), chapter(3)]);
		raiseTo(3);
		store.saveTranslation(row(1, 3, "hash-1"), []);
		expect(store.releasedTranslation(1, "translate")).toMatchObject({
			text: expect.stringContaining("Hello."),
		});
		raiseTo(4);
		expect(store.clearance()).toBe(4);
		expect(store.releasedTranslation(1, "translate")).toBeNull();
		expect(store.latestTranslation(1, "translate")).toMatchObject({
			status: "done",
			generation: 3,
		});
		expect(store.translationInfo(1, "translate")).toMatchObject({ released: false });
		expect(store.listTranslations("translate")).toEqual([
			expect.objectContaining({ rawIndex: 1, released: false }),
		]);
	});

	test("a current row of a chapter whose notes block it is not released", () => {
		store.replaceChapters("raw", [chapter(1)]);
		const generation = store.clearance();
		store.saveTranslation(row(1, generation, "hash-1"), []);
		store.saveNotes(notes(1, flags({ checkRefused: true })));
		expect(store.clearance()).toBe(generation);
		expect(store.releasedTranslation(1, "translate")).toBeNull();
		expect(store.translationInfo(1, "translate")?.released).toBe(false);
	});

	test("the row id names this exact row, and a new save gets a new one", () => {
		store.replaceChapters("raw", [chapter(1)]);
		const generation = store.clearance();
		store.saveTranslation(row(1, generation, "a"), []);
		const first = store.translationInfo(1, "translate")?.id;
		expect(store.releasedTranslation(1, "translate")?.id).toBe(first ?? -1);
		store.saveTranslation(row(1, generation, "b"), []);
		const second = store.latestTranslation(1, "translate");
		expect(second?.id).not.toBe(first);
		expect(second).toMatchObject({ promptHash: "b" });
	});
});

describe("restampTranslation", () => {
	beforeEach(() => {
		store.replaceChapters("raw", [chapter(1), chapter(2), chapter(3)]);
		raiseTo(3);
	});

	test("the row's own hash makes it released; another hash does not", () => {
		store.saveTranslation(row(1, 3, "hash-1"), []);
		raiseTo(4);
		expect(store.restampTranslation(1, "translate", "other", 4)).toBe(false);
		expect(store.releasedTranslation(1, "translate")).toBeNull();
		expect(store.restampTranslation(1, "translate", "hash-1", 4)).toBe(true);
		expect(store.releasedTranslation(1, "translate")).toMatchObject({ generation: 4 });
		expect(store.restampTranslation(1, "translate", "hash-1", 4)).toBe(false);
	});

	test("a restamp built at a generation the counter has left writes nothing", () => {
		store.saveTranslation(row(1, 3, "hash-1"), []);
		raiseTo(4);
		// The caller compared prompts at 4; a raise to 5 lands before its write.
		raiseTo(5);
		expect(store.restampTranslation(1, "translate", "hash-1", 4)).toBe(false);
		expect(store.latestTranslation(1, "translate")?.generation).toBe(3);
		expect(store.releasedTranslation(1, "translate")).toBeNull();
	});

	test("a refused row is never restamped, and a row without a hash cannot be", () => {
		const refused: Translation = {
			...row(1, 3, null),
			status: "refused",
			refusedBy: ["claude-api"],
			unasked: [],
			detail: "declined",
		};
		store.saveTranslation(refused, []);
		store.saveTranslation(row(2, 3, null), []);
		raiseTo(4);
		expect(store.restampTranslation(1, "translate", "", 4)).toBe(false);
		expect(store.latestTranslation(1, "translate")?.generation).toBe(3);
		expect(store.restampTranslation(2, "translate", "", 4)).toBe(false);
		expect(store.latestTranslation(2, "translate")?.generation).toBe(3);
	});
});

describe("releasedChapter", () => {
	test("raw: the chapter unless its notes block it", () => {
		store.replaceChapters("raw", [chapter(1), chapter(2)]);
		expect(store.releasedChapter("raw", 1)?.title).toBe("raw title 1");
		store.saveNotes(notes(1, flags({ minorsInSexualContent: true })));
		expect(store.releasedChapter("raw", 1)).toBeNull();
		expect(store.releasedChapter("raw", 2)?.text).toBe("raw text 2");
		expect(store.releasedChapter("raw", 9)).toBeNull();
	});

	test("human 9: null without alignment and before raw 9 is checked, shown once it is clean, null after a first-check flag", () => {
		const raws = Array.from({ length: 10 }, (_, i) => chapter(i + 1));
		const humans = Array.from({ length: 10 }, (_, i) => chapter(i + 1, "human"));
		store.replaceChapters("raw", raws);
		store.replaceChapters("human", humans);
		expect(store.releasedChapter("human", 9)).toBeNull();

		store.saveAlignment(
			raws.map((c) => ({
				raw: { from: c.index, to: c.index },
				human: { from: c.index, to: c.index },
				confidence: 1,
				method: "auto" as const,
			})),
		);
		expect(store.releasedChapter("human", 9)).toBeNull();

		store.saveNotes(notes(9));
		expect(store.releasedChapter("human", 9)).toMatchObject({
			title: "human title 9",
			sha256: "human-9",
		});

		// A second store on the same rules: raw 9 flagged at its first check raises nothing.
		const fresh = openStore(":memory:");
		try {
			fresh.replaceChapters("raw", raws);
			fresh.replaceChapters("human", humans);
			fresh.saveAlignment([
				{ raw: { from: 9, to: 9 }, human: { from: 9, to: 9 }, confidence: 1, method: "auto" },
			]);
			const generation = fresh.clearance();
			fresh.saveNotes({ ...notes(9, flags({ minorsInSexualContent: true })), generation });
			expect(fresh.clearance()).toBe(generation);
			expect(fresh.releasedChapter("human", 9)).toBeNull();
		} finally {
			fresh.close();
		}
	});

	test("human: a pair of several raw chapters needs clean notes on every one", () => {
		store.replaceChapters("raw", [chapter(1), chapter(2)]);
		store.replaceChapters("human", [chapter(1, "human")]);
		store.saveAlignment([
			{ raw: { from: 1, to: 2 }, human: { from: 1, to: 1 }, confidence: 1, method: "auto" },
		]);
		store.saveNotes(notes(1));
		expect(store.releasedChapter("human", 1)).toBeNull();
		store.saveNotes(notes(2));
		expect(store.releasedChapter("human", 1)?.index).toBe(1);
		store.saveNotes(notes(2, flags({ checkRefused: true })));
		expect(store.releasedChapter("human", 1)).toBeNull();
	});
});

test("bump records the highest run id, and setMeta refuses the key", () => {
	expect(store.clearanceRaisedAfterRun()).toBeNull();
	store.replaceChapters("raw", [chapter(1)]);
	const later = store.startRun("learn");
	store.replaceChapters("raw", [{ ...chapter(1), sha256: "changed" }]);
	expect(store.clearanceRaisedAfterRun()).toBe(later);
	expect(later).toBeGreaterThan(runId);
	expect(() => store.setMeta("clearance_raised_run", "0")).toThrow(/only by the store/);
});

test("schema 4 to 5: rows keep their generation, prompt_hash is NULL, the counter is unchanged", () => {
	const dir = mkdtempSync(join(tmpdir(), "tsuzuki-schema5-"));
	try {
		const path = join(dir, "tsuzuki.db");
		const before = openStore(path);
		before.replaceChapters("raw", [chapter(1)]);
		before.replaceChapters("raw", [{ ...chapter(1), sha256: "changed" }]);
		const generation = before.clearance();
		const run = before.startRun("translate");
		before.saveTranslation({ ...row(1, generation, "dropped"), runId: run }, []);
		before.close();

		// Back to the schema 4 shape: no prompt_hash column, version 4.
		const old = new Database(path);
		old.run("ALTER TABLE translations DROP COLUMN prompt_hash");
		old.run("UPDATE meta SET value = '4' WHERE key = 'schema_version'");
		old.close();

		const upgraded = openStore(path);
		try {
			expect(upgraded.getMeta("schema_version")).toBe("7");
			expect(upgraded.clearance()).toBe(generation);
			expect(upgraded.latestTranslation(1, "translate")).toMatchObject({
				generation,
				promptHash: null,
			});
			expect(upgraded.releasedTranslation(1, "translate")?.generation).toBe(generation);
		} finally {
			upgraded.close();
		}
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
});
