// exportBook and epubState (ADR 0002): an EPUB is served only while its bytes
// match its manifest and every item of text in it is still released.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import { BOOKS, fakeEngines, HUMAN, prepareNovel, RAW, tsuzuki } from "../../tests/e2e/helpers.ts";
import type { Workspace } from "../core/store.ts";
import type { Chapter, ChapterNotes, Translation } from "../core/types.ts";
import { ZERO_USAGE } from "../core/types.ts";
import { chapterFileName } from "../ingest/index.ts";
import { initWorkspace, openWorkspace } from "../store/index.ts";
import { writeChapterOutput } from "../translate/output.ts";
import { epubState, exportBook, exportNovel } from "./export.ts";

async function spineTexts(path: string): Promise<string[]> {
	const epub = await Epub.from(path, { readonly: true });
	try {
		const spine = await epub.getSpineItems();
		return await Promise.all(spine.map((item) => epub.readItemContents(item.id, "utf-8")));
	} finally {
		epub.discardAndClose();
	}
}

const BLOCKED = HUMAN + 1;
const machineLine = (n: number) => BOOKS.zh.human(n)[0] ?? "";

describe("exportBook after a translated chapter is blocked (the pipeline)", () => {
	const { engines } = fakeEngines("zh");
	let novel = "";
	let cleanup = () => {};

	beforeAll(async () => {
		({ novel, cleanup } = await prepareNovel("zh", engines));
		const translated = await tsuzuki(["translate", "-C", novel], engines);
		if (translated.code !== 0) throw new Error(translated.stderr);
	});
	afterAll(() => cleanup());

	async function withWorkspace<T>(fn: (workspace: Workspace) => Promise<T> | T): Promise<T> {
		const workspace = openWorkspace(novel);
		try {
			return await fn(workspace);
		} finally {
			workspace.close();
		}
	}

	test("a fresh build is valid and up to date and holds the translation", async () => {
		await withWorkspace(async (workspace) => {
			const result = await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(result.counts).toEqual({
				human: 0,
				translated: RAW - HUMAN,
				flagged: 0,
				refused: 0,
				blocked: 0,
				pending: 0,
			});
			expect(epubState(workspace)).toMatchObject({ kind: "valid", upToDate: true });
			const texts = await spineTexts(workspace.paths.epub);
			expect(texts[0]).toContain(machineLine(BLOCKED));
		});
	});

	test("the block makes the file invalid, and the rebuild leaves out every chapter", async () => {
		await withWorkspace(async (workspace) => {
			const { store, paths } = workspace;
			store.blockForMinors([{ from: BLOCKED, to: BLOCKED }], "test-refusal", "test-model");
			// The translate row is still `done`, but nothing of it may be shown.
			expect(store.latestTranslation(BLOCKED, "translate")?.status).toBe("done");
			expect(store.releasedTranslation(BLOCKED, "translate")).toBeNull();
			expect(epubState(workspace).kind).toBe("invalid");

			// Every row is stale after the raise: out/ is emptied until translate runs again.
			const result = await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(result).toEqual({ chapters: 0, epubPath: null, counts: null });
			expect(existsSync(paths.epub)).toBe(false);
			expect(epubState(workspace).kind).toBe("none");
			const file = join(paths.chaptersDir, chapterFileName(BLOCKED, RAW));
			expect(existsSync(file)).toBe(false);
		});
	});
});

// A novel built straight through the store: raw 1-13, fan 1-10 paired 1:1,
// every raw chapter checked clean, and raw 11-13 translated with a prompt hash.
describe("epubState", () => {
	let root = "";
	let workspace: Workspace;

	const chapter = (side: Chapter["side"], index: number): Chapter => ({
		side,
		index,
		title: `${side} ${index}`,
		text: `${side === "raw" ? "原文" : "Fan text"} ${index}`,
		sourceRef: `${index}.txt`,
		sha256: `${side}-${index}`,
	});
	const notes = (rawIndex: number, minors = false): ChapterNotes => ({
		rawIndex,
		summary: "",
		terms: [],
		contentFlags: { sexualContent: "none", minorsInSexualContent: minors, checkRefused: false },
		model: "claude-haiku-5-5",
		generation: workspace.store.clearance(),
		promptHash: null,
	});
	const row = (rawIndex: number, runId: number): Translation => ({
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
		generation: workspace.store.clearance(),
		status: "done",
		text: `# Chapter ${rawIndex}\n\nMachine text ${rawIndex}.`,
		findings: [],
		prefixHash: "prefix",
		promptHash: `prompt-${rawIndex}`,
	});
	const restampAll = () => {
		for (let i = HUMAN + 1; i <= RAW; i++) {
			expect(workspace.store.restampTranslation(i, "translate", `prompt-${i}`)).toBe(true);
		}
	};

	beforeEach(() => {
		root = mkdtempSync(join(tmpdir(), "tsuzuki-epub-state-"));
		workspace = initWorkspace(join(root, "novel"), {
			title: "Book",
			author: null,
			sourceLang: "zh",
		});
		const { store } = workspace;
		store.replaceChapters(
			"raw",
			Array.from({ length: RAW }, (_, i) => chapter("raw", i + 1)),
		);
		store.replaceChapters(
			"human",
			Array.from({ length: HUMAN }, (_, i) => chapter("human", i + 1)),
		);
		store.saveAlignment(
			Array.from({ length: HUMAN }, (_, i) => ({
				raw: { from: i + 1, to: i + 1 },
				human: { from: i + 1, to: i + 1 },
				confidence: 1,
				method: "auto" as const,
			})),
		);
		for (let i = 1; i <= RAW; i++) store.saveNotes(notes(i));
		const runId = store.startRun("translate");
		for (let i = HUMAN + 1; i <= RAW; i++) store.saveTranslation(row(i, runId), []);
	});
	afterEach(() => {
		workspace.close();
		rmSync(root, { recursive: true, force: true });
	});

	test("none before a build; valid and up to date after one, with every item in the manifest", async () => {
		expect(epubState(workspace)).toEqual({ kind: "none" });
		await exportNovel(workspace, { withHuman: true, epubPath: null });
		const state = epubState(workspace);
		if (state.kind !== "valid") throw new Error(`expected a valid EPUB, got ${state.kind}`);
		expect(state.upToDate).toBe(true);
		expect(state.name).toBe("book.epub");
		expect(Buffer.from(state.bytes).equals(readFileSync(workspace.paths.epub))).toBe(true);
		expect(state.manifest.withHuman).toBe(true);
		expect(state.manifest.counts).toMatchObject({ human: HUMAN, translated: RAW - HUMAN });
		expect(state.manifest.items).toContainEqual({ human: 9, sha256: "human-9" });
		const row11 = workspace.store.translationInfo(11, "translate")?.id;
		expect(state.manifest.items).toContainEqual({ raw: 11, row: row11 ?? -1 });
	});

	test("U21: a blocked raw chapter withdraws its fan chapter, even once every machine row is restamped", async () => {
		await exportBook(workspace, { withHuman: true, epubPath: null });
		workspace.store.saveNotes(notes(9, true));
		restampAll();
		expect(epubState(workspace).kind).toBe("invalid");

		const rebuilt = await exportNovel(workspace, { withHuman: true, epubPath: null });
		expect(rebuilt.counts).toMatchObject({ human: HUMAN - 1, blocked: 1 });
		expect(epubState(workspace)).toMatchObject({ kind: "valid", upToDate: true });
		const texts = await spineTexts(workspace.paths.epub);
		expect(texts.join("\n")).not.toContain("Fan text 9");
		expect(texts[8]).toContain("Chapter 9 is not translated");
	});

	test("U21: a cleared alignment releases no fan chapter, and the old file is invalid", async () => {
		await exportBook(workspace, { withHuman: true, epubPath: null });
		workspace.store.saveAlignment([]);
		restampAll();
		expect(epubState(workspace).kind).toBe("invalid");

		const rebuilt = await exportBook(workspace, { withHuman: true, epubPath: null });
		expect(rebuilt.counts?.human).toBe(0);
		const state = epubState(workspace);
		if (state.kind !== "valid") throw new Error(`expected a valid EPUB, got ${state.kind}`);
		expect(state.manifest.items.some((item) => "human" in item)).toBe(false);
		expect((await spineTexts(workspace.paths.epub)).join("\n")).not.toContain("Fan text");
	});

	test("U27: two builds interleaved so one's manifest and the other's file remain are invalid", async () => {
		let release = () => {};
		const held = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered = () => {};
		const waiting = new Promise<void>((resolve) => {
			entered = resolve;
		});
		// The first build writes its manifest, then waits to rename until the second is done.
		const first = exportBook(
			workspace,
			{ withHuman: true, epubPath: null },
			{
				rename: async (from, to) => {
					entered();
					await held;
					await rename(from, to);
				},
			},
		);
		await waiting;
		await exportBook(workspace, { withHuman: false, epubPath: null });
		expect(epubState(workspace)).toMatchObject({ kind: "valid" });
		release();
		await first;
		expect(epubState(workspace).kind).toBe("invalid");
	});

	test("U27: a crash between the manifest and the rename leaves the file invalid", async () => {
		await exportBook(workspace, { withHuman: false, epubPath: null });
		const crash = exportBook(
			workspace,
			{ withHuman: true, epubPath: null },
			{
				rename: async () => {
					throw new Error("crashed");
				},
			},
		);
		await expect(crash).rejects.toThrow("crashed");
		expect(epubState(workspace).kind).toBe("invalid");
	});

	test("a file swapped under an unchanged manifest is invalid", async () => {
		await exportBook(workspace, { withHuman: false, epubPath: null });
		writeFileSync(workspace.paths.epub, "not the book");
		expect(epubState(workspace).kind).toBe("invalid");
	});

	test("a flag makes the file invalid; restamping every row makes the same file valid again", async () => {
		await exportBook(workspace, { withHuman: false, epubPath: null });
		const before = readFileSync(workspace.paths.epub);
		workspace.store.saveNotes(notes(3, true));
		expect(epubState(workspace).kind).toBe("invalid");
		restampAll();
		const state = epubState(workspace);
		expect(state).toMatchObject({ kind: "valid", upToDate: true });
		expect(state.kind === "valid" && Buffer.from(state.bytes).equals(before)).toBe(true);
	});

	test("a changed choice or a new row leaves the file valid but not up to date", async () => {
		await exportBook(workspace, { withHuman: false, epubPath: null });
		workspace.saveConfig({ ...workspace.config, export: { withHuman: true } });
		expect(epubState(workspace)).toMatchObject({ kind: "valid", upToDate: false });
		workspace.saveConfig({ ...workspace.config, export: { withHuman: false } });
		expect(epubState(workspace)).toMatchObject({ kind: "valid", upToDate: true });
		workspace.store.saveTranslation(row(12, workspace.store.startRun("translate")), []);
		expect(epubState(workspace)).toMatchObject({ kind: "invalid" });
	});

	test("U20: a drained job saved under an old generation writes no chapter file and removes the old one", async () => {
		const { store, paths } = workspace;
		const file = join(paths.chaptersDir, chapterFileName(12, RAW));
		await writeChapterOutput(workspace, 12);
		expect(readFileSync(file, "utf8")).toContain("Machine text 12.");

		const generation = store.clearance();
		store.saveNotes(notes(2, true));
		// The job drains after the raise and saves with the stamp it was built at.
		store.saveTranslation({ ...row(12, store.startRun("translate")), generation }, []);
		await writeChapterOutput(workspace, 12);
		expect(existsSync(file)).toBe(false);
		await writeChapterOutput(workspace, 12);
		expect(existsSync(file)).toBe(false);
	});

	test("cleanup removes every chapter file without a released row", async () => {
		const { store, paths } = workspace;
		await exportBook(workspace, { withHuman: false, epubPath: null });
		const file = (i: number) => join(paths.chaptersDir, chapterFileName(i, RAW));
		expect([11, 12, 13].map((i) => existsSync(file(i)))).toEqual([true, true, true]);
		writeFileSync(join(paths.chaptersDir, "0005.md"), "# Old\n\nLeft over.");
		writeFileSync(join(paths.chaptersDir, "notes.md"), "The owner's file.");
		store.saveNotes(notes(4, true));
		expect(store.restampTranslation(11, "translate", "prompt-11")).toBe(true);
		await exportBook(workspace, { withHuman: false, epubPath: null });
		expect([11, 12, 13].map((i) => existsSync(file(i)))).toEqual([true, false, false]);
		expect(existsSync(join(paths.chaptersDir, "0005.md"))).toBe(false);
		expect(existsSync(join(paths.chaptersDir, "notes.md"))).toBe(true);
	});
});
