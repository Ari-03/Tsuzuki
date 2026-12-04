// Read views that combine clearance state with text assemble it from one
// state of the database (U45), and count or show only what is released (U49).
// The novel is built straight in the store, no engine involved.

import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import type { Store, Workspace } from "../../../src/core/store.ts";
import { type Chapter, type ChapterNotes, ZERO_USAGE } from "../../../src/core/types.ts";
import { initWorkspace, openWorkspace } from "../../../src/store/index.ts";
import { BOOKS, fakeEngines } from "../../../tests/e2e/helpers.ts";
import { chapterRows, chapterView } from "./chapters.ts";
import { readNovel } from "./library.ts";
import { configureRuntime, runtime } from "./runtime.ts";
import { exportView, importTitles, learnedView, pipelineView, workspaceSummary } from "./views.ts";

const SECRET_TITLE = "这个标题绝不能出现";

let cleanups: (() => void)[] = [];
afterEach(() => {
	for (const cleanup of cleanups.reverse()) cleanup();
	cleanups = [];
});

const sha = (text: string) => createHash("sha256").update(text).digest("hex");

function chapter(side: Chapter["side"], index: number, title?: string): Chapter {
	const book = BOOKS.zh;
	const text = (side === "raw" ? book.raw(index) : book.human(index)).join("\n\n");
	const name = title ?? (side === "raw" ? book.title(index) : `Chapter ${index}`);
	return { side, index, title: name, text, sourceRef: `${index}.txt`, sha256: sha(text) };
}

function notes(rawIndex: number, generation: number, minors = false): ChapterNotes {
	return {
		rawIndex,
		summary: "The hero walks.",
		terms: [],
		contentFlags: {
			sexualContent: minors ? "explicit" : "none",
			minorsInSexualContent: minors,
			checkRefused: false,
		},
		model: "claude-haiku-5-5",
		generation,
		promptHash: null,
	};
}

/**
 * A zh novel: raw 1..4 (4 titled `SECRET_TITLE`), human 1..2 paired 1↔1 and
 * 2↔2, clean notes on 1..3, raw 4 flagged for minors, and done translate rows
 * for 3 and 4 (4's is never released), and a current learned bundle.
 * Translation starts at raw 3.
 */
function novel() {
	const root = mkdtempSync(join(tmpdir(), "tsuzuki-snapshot-"));
	const dir = join(root, "novel");
	const workspace = initWorkspace(dir, { title: "Snapshot", author: null, sourceLang: "zh" });
	cleanups.push(() => {
		workspace.close();
		rmSync(root, { recursive: true, force: true });
	});
	const { store } = workspace;
	store.replaceChapters("raw", [
		chapter("raw", 1),
		chapter("raw", 2),
		chapter("raw", 3),
		chapter("raw", 4, SECRET_TITLE),
	]);
	store.replaceChapters("human", [chapter("human", 1), chapter("human", 2)]);
	store.saveAlignment([
		{ raw: { from: 1, to: 1 }, human: { from: 1, to: 1 }, confidence: 1, method: "auto" },
		{ raw: { from: 2, to: 2 }, human: { from: 2, to: 2 }, confidence: 1, method: "auto" },
	]);
	for (const index of [1, 2, 3]) store.saveNotes(notes(index, store.clearance()));
	store.saveNotes(notes(4, store.clearance(), true));
	const generation = store.clearance();
	const runId = store.startRun("translate");
	for (const rawIndex of [3, 4]) {
		store.saveTranslation(
			{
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
				costUsd: 0.01,
				costIsEstimate: false,
				createdAt: "2026-12-04T00:00:00.000Z",
				generation,
				status: "done",
				text: "Ming walked.",
				findings: [],
				prefixHash: "p",
				promptHash: null,
			},
			[],
		);
	}
	workspace.saveLearned(
		{ glossary: { version: 1, sourceLang: "zh", entries: [] }, styleGuide: "Plain past tense." },
		store.clearance(),
	);
	return { dir, workspace };
}

/**
 * `workspace` with a store that records every member read outside a
 * `snapshot`. Reads inside one see a single state of the database.
 */
function watched(workspace: Workspace) {
	const { store } = workspace;
	const outside = new Set<string>();
	let depth = 0;
	const snapshot: Store["snapshot"] = (read) =>
		store.snapshot(() => {
			depth++;
			try {
				return read();
			} finally {
				depth--;
			}
		});
	const proxy = new Proxy(store, {
		get(target, key, receiver) {
			if (key === "snapshot") return snapshot;
			if (depth === 0) outside.add(String(key));
			return Reflect.get(target, key, receiver);
		},
	});
	return { workspace: { ...workspace, store: proxy }, outside };
}

describe("U45: each view reads the store inside one snapshot", () => {
	const views: [string, (workspace: Workspace) => unknown][] = [
		["the chapter table", chapterRows],
		["the reader", (w) => chapterView(w, 3, "translate")],
		["the glossary page", learnedView],
		["the export page", exportView],
		["the library card", (w) => workspaceSummary("novel", w)],
		["the import receipt", (w) => importTitles(w, [{ side: "raw", index: 4 }])],
	];
	for (const [name, view] of views) {
		test(name, () => {
			const watch = watched(novel().workspace);
			view(watch.workspace);
			expect([...watch.outside]).toEqual([]);
		});
	}
});

test("U45: a reimport between the table's reads never pairs a blocked text's title with a state that shows it", () => {
	const { dir, workspace } = novel();
	// Another connection, as a terminal `tsuzuki import` would be: raw 2 now holds raw 4's text,
	// which is blocked, so raw 2 gets raw 4's flagged notes back in the same write.
	const reimport = () => {
		const other = openWorkspace(dir, { exclusive: "import" });
		try {
			other.store.replaceChapters("raw", [
				chapter("raw", 1),
				{ ...chapter("raw", 4, SECRET_TITLE), index: 2 },
				chapter("raw", 3),
				chapter("raw", 4, SECRET_TITLE),
			]);
		} finally {
			other.close();
		}
	};
	let fired = false;
	const store: Store = {
		...workspace.store,
		listNotes: (range) => {
			const read = workspace.store.listNotes(range);
			if (!fired) {
				fired = true;
				reimport();
			}
			return read;
		},
	};
	const rows = chapterRows({ ...workspace, store });
	expect(fired).toBe(true);
	expect(JSON.stringify(rows)).not.toContain(SECRET_TITLE);
	// Read again, after the write: raw 2 is blocked and carries no title.
	expect(chapterRows(workspace).find((row) => row.index === 2)).toMatchObject({
		state: "blocked",
		title: "",
	});
});

test("U49: the library card counts only released translations", () => {
	const { workspace } = novel();
	const { store } = workspace;
	// Raw 3's row is released; raw 4's chapter is blocked.
	const before = workspaceSummary("novel", workspace);
	expect(before.error === null && before.translate).toEqual({ translated: 1, total: 2 });
	// A changed holdout raises the generation: raw 3's row is stale until translate runs again.
	store.setHoldout(1);
	store.setHoldout(2);
	expect(store.translationInfo(3, "translate")?.released).toBe(false);
	const after = workspaceSummary("novel", workspace);
	expect(after.error === null && after.translate).toEqual({ translated: 0, total: 2 });
});

// What a learn save in another process does first: unstamp the bundle, then write
// glossary.json, here with a term the page must not show as current.
const REBUILT_TERM = "新学的词";
function startRebuild(dir: string) {
	const other = openWorkspace(dir, { exclusive: "learn" });
	try {
		other.store.setMeta("learned_generation", "none");
		const entry = {
			source: REBUILT_TERM,
			rendering: "New Word",
			type: "other",
			gender: "unknown",
			aliases: [],
			status: "provisional",
			origin: "human",
			acceptedRenderings: [],
			reading: null,
			allowShort: false,
			chapterCount: 1,
			firstSeen: 1,
			note: null,
		};
		const glossary = { version: 1, sourceLang: "zh", entries: [entry] };
		writeFileSync(other.paths.glossary, JSON.stringify(glossary));
	} finally {
		other.close();
	}
}

/**
 * Starts a rebuild from another connection right after the first read of the
 * learned stamp in `workspace`, between the two stamp reads of `readLearned`.
 */
function rebuildDuringStampRead(dir: string, workspace: Workspace) {
	const { store } = workspace;
	const getMeta = store.getMeta;
	let fired = false;
	store.getMeta = (key) => {
		const value = getMeta(key);
		if (key === "learned_generation" && !fired) {
			fired = true;
			startRebuild(dir);
		}
		return value;
	};
	cleanups.push(() => {
		store.getMeta = getMeta;
	});
	return () => fired;
}

describe("U55: a learn save that overlaps a view's read is never shown as current", () => {
	const { engines } = fakeEngines("zh");

	test("the glossary page", () => {
		const { dir, workspace } = novel();
		const fired = rebuildDuringStampRead(dir, workspace);
		const view = learnedView(workspace);
		expect(fired()).toBe(true);
		expect(view.current).toBe(false);
		expect(JSON.stringify(view)).not.toContain(REBUILT_TERM);
	});

	test("the pipeline page", () => {
		const { dir, workspace } = novel();
		const fired = rebuildDuringStampRead(dir, workspace);
		const view = pipelineView(workspace, engines);
		expect(fired()).toBe(true);
		expect(view.steps.find((step) => step.id === "learn")?.state).not.toBe("done");
	});

	test("a read server function, whose snapshot holds the whole reply", () => {
		const { dir } = novel();
		const before = runtime().libraryRoot;
		configureRuntime({ libraryRoot: dirname(dir) });
		cleanups.push(() => configureRuntime({ libraryRoot: before }));
		const view = readNovel(basename(dir), (workspace) => {
			// The snapshot has begun; a rebuild starts before the view reads the bundle.
			workspace.store.clearance();
			startRebuild(dir);
			return { learned: learnedView(workspace), pipeline: pipelineView(workspace, engines) };
		});
		// What was read before the rebuild began, whole, or nothing from the rebuild.
		expect(JSON.stringify(view)).not.toContain(REBUILT_TERM);
	});
});
