// exportBook and epubState (ADR 0002): an EPUB is served only while its bytes
// match its manifest and every item of text in it is still released.

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { rename } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { Epub } from "@storyteller-platform/epub";
import {
	BOOKS,
	fakeEngines,
	HUMAN,
	prepareNovel,
	RAW,
	reply,
	tsuzuki,
} from "../../tests/e2e/helpers.ts";
import type { Workspace } from "../core/store.ts";
import type { Chapter, ChapterNotes, Translation } from "../core/types.ts";
import { ZERO_USAGE } from "../core/types.ts";
import { chapterFileName } from "../ingest/index.ts";
import { initWorkspace, openStore, openWorkspace, withManagedFiles } from "../store/index.ts";
import {
	evalStampPath,
	publishEval,
	releasedEvalRun,
	type SavedEvalChapter,
} from "../translate/eval-stamp.ts";
import { writeChapterOutput } from "../translate/output.ts";
import { epubState, exportBook, exportNovel, withdrawUnreleased } from "./export.ts";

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
// A fan item's identity in a manifest: its title and its text (U43).
const fanHash = (title: string, text: string) =>
	createHash("sha256")
		.update(JSON.stringify([title, text]))
		.digest("hex");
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

	// A build writes, so it holds the novel's lock like every command that does.
	async function withWorkspace<T>(fn: (workspace: Workspace) => Promise<T> | T): Promise<T> {
		const workspace = openWorkspace(novel, { exclusive: "test" });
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

describe("withdrawal after a clearance change outside a run (U38)", () => {
	const { engines } = fakeEngines("zh");
	let root = "";
	let novel = "";
	let cleanup = () => {};

	beforeEach(async () => {
		({ root, novel, cleanup } = await prepareNovel("zh", engines));
		for (const args of [["eval"], ["translate"], ["export"]]) {
			const result = await tsuzuki([...args, "-C", novel], engines);
			if (result.code !== 0) throw new Error(result.stderr);
		}
	});
	afterEach(() => cleanup());

	// Every file the owner can open directly that holds released text: the chapter files, the
	// EPUB, and the eval run's markdown copy and side-by-side files.
	function ownerFiles(): string[] {
		const workspace = openWorkspace(novel);
		try {
			const { chaptersDir, epub, evalDir } = workspace.paths;
			const runs = readdirSync(evalDir).filter((name) => /^\d+$/.test(name));
			return [
				...readdirSync(chaptersDir).map((name) => join(chaptersDir, name)),
				...(existsSync(epub) ? [epub] : []),
				...readdirSync(evalDir)
					.filter((name) => name.endsWith(".md"))
					.map((name) => join(evalDir, name)),
				...runs.flatMap((run) =>
					readdirSync(join(evalDir, run)).map((name) => join(evalDir, run, name)),
				),
			];
		} finally {
			workspace.close();
		}
	}

	const expectSomeOfEach = (files: string[]) => {
		expect(files.some((f) => f.endsWith(".epub"))).toBe(true);
		expect(files.some((f) => /chapters\/\d+\.md$/.test(f))).toBe(true);
		expect(files.some((f) => /eval\/\d+\/\d+\.md$/.test(f))).toBe(true);
		expect(files.some((f) => /eval\/report-\d+\.md$/.test(f))).toBe(true);
	};

	test("a reimport that changes a raw chapter removes every file holding text set aside", async () => {
		expectSomeOfEach(ownerFiles());
		writeFileSync(join(root, "raw", "11.txt"), "第十一章\n\n新的文字。");
		const result = await tsuzuki(["import", "-C", novel, "--raw", join(root, "raw")], engines);
		expect(result.code).toBe(0);
		expect(ownerFiles()).toEqual([]);
	});

	test("a run that ends paused on a clearance change removes every file holding text set aside", async () => {
		expectSomeOfEach(ownerFiles());
		// The judge names minors: the eval pauses for clearance-changed. An eval writes no
		// chapter file or EPUB, so only the run's own ending can withdraw them.
		const refusing = fakeEngines("zh", (request) =>
			request.purpose === "eval-judge"
				? { kind: "refusal", category: "involves a minor" }
				: reply("zh", request),
		);
		const result = await tsuzuki(["eval", "--judge", "-C", novel], refusing.engines);
		expect(refusing.fake.calls.some((c) => c.purpose === "eval-judge")).toBe(true);
		expect(result.stdout).toContain("eval paused: raw chapter");
		expect(ownerFiles()).toEqual([]);
	});

	test("an alignment change removes every file holding text set aside", async () => {
		expectSomeOfEach(ownerFiles());
		const result = await tsuzuki(["align", "-C", novel, "--set", "raw:9-10=human:9-10"], engines);
		expect(result.code).toBe(0);
		expect(ownerFiles()).toEqual([]);
	});
});

describe("tsuzuki export and the novel's lock", () => {
	const { engines } = fakeEngines("zh");
	let novel = "";
	let cleanup = () => {};

	beforeAll(async () => {
		({ novel, cleanup } = await prepareNovel("zh", engines));
		const translated = await tsuzuki(["translate", "-C", novel], engines);
		if (translated.code !== 0) throw new Error(translated.stderr);
	});
	afterAll(() => cleanup());

	test("a bare export waits for no one: it is refused while another command holds the novel", async () => {
		const holder = openWorkspace(novel, { exclusive: "flag" });
		try {
			const result = await tsuzuki(["export", "-C", novel], engines);
			expect(result.code).not.toBe(0);
			expect(result.stderr).toContain("Another tsuzuki command (flag");
		} finally {
			holder.close();
		}
		expect((await tsuzuki(["export", "-C", novel], engines)).code).toBe(0);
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
			const { store } = workspace;
			expect(store.restampTranslation(i, "translate", `prompt-${i}`, store.clearance())).toBe(true);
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
		expect(state.manifest.items).toContainEqual({
			human: 9,
			sha256: fanHash("human 9", "Fan text 9"),
		});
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

	test("U27, U64: a second build in one process waits for the first, so file and manifest are one build's", async () => {
		const held = Promise.withResolvers<void>();
		const entered = Promise.withResolvers<void>();
		// The first build writes its manifest, then waits to rename.
		const first = exportBook(
			workspace,
			{ withHuman: true, epubPath: null },
			{
				rename: async (from, to) => {
					entered.resolve();
					await held.promise;
					await rename(from, to);
				},
			},
		);
		await entered.promise;
		let secondDone = false;
		const second = exportBook(workspace, { withHuman: false, epubPath: null }).then(() => {
			secondDone = true;
		});
		await Bun.sleep(50);
		expect(secondDone).toBe(false);
		held.resolve();
		await first;
		await second;
		expect(epubState(workspace)).toMatchObject({ kind: "valid", manifest: { withHuman: false } });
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

	test("U43: a fan chapter whose title changed, its text not, makes the file invalid", async () => {
		const { store } = workspace;
		await exportBook(workspace, { withHuman: true, epubPath: null });
		const groups = store.getAlignment();
		// Same text, new title: the file still embeds the old one.
		store.replaceChapters(
			"human",
			Array.from({ length: HUMAN }, (_, i) =>
				i + 1 === 9 ? { ...chapter("human", 9), title: "A new title" } : chapter("human", i + 1),
			),
		);
		store.saveAlignment(groups);
		restampAll();
		expect(store.releasedChapter("human", 9)?.title).toBe("A new title");
		expect(epubState(workspace).kind).toBe("invalid");
	});

	test("U43: a manifest that names fan chapters by their text alone reads as invalid", async () => {
		const { store, paths } = workspace;
		await exportBook(workspace, { withHuman: true, epubPath: null });
		const key = `epub_build:${resolve(paths.epub)}`;
		const manifest = JSON.parse(store.getMeta(key) ?? "{}");
		manifest.items = manifest.items.map((item: { human?: number }) =>
			item.human === undefined ? item : { human: item.human, sha256: `human-${item.human}` },
		);
		store.setMeta(key, JSON.stringify(manifest));
		expect(epubState(workspace).kind).toBe("invalid");
	});

	test("U45: a write from another connection during the read cannot mix two states into one answer", async () => {
		const { store, paths } = workspace;
		await exportBook(workspace, { withHuman: false, epubPath: null });
		// Another connection saves a new row for raw 11 just as the last item is checked: the
		// file's row 11 is no longer released after that write. One answer must hold for one
		// state: valid and up to date before the write, invalid after it.
		const writer = openStore(paths.database);
		let wrote = false;
		const racing: Workspace = {
			...workspace,
			store: {
				...store,
				translationInfo: (rawIndex, purpose) => {
					if (rawIndex === RAW && !wrote) {
						wrote = true;
						writer.saveTranslation(row(11, writer.startRun("translate")), []);
					}
					return store.translationInfo(rawIndex, purpose);
				},
			},
		};
		try {
			const state = epubState(racing);
			expect(wrote).toBe(true);
			expect(state.kind === "invalid" || (state.kind === "valid" && state.upToDate)).toBe(true);
		} finally {
			writer.close();
		}
	});

	test("withdrawUnreleased keeps what is released and removes the rest", async () => {
		const { store, paths } = workspace;
		await exportBook(workspace, { withHuman: true, epubPath: null });
		writeFileSync(join(paths.chaptersDir, "notes.md"), "The owner's file.");
		const facts = {
			chapters: 0,
			models: null,
			measuredUsd: 0,
			perChapterUsd: null,
			per1kUsd: null,
			cacheShare: null,
			leftChapters: 0,
			projectedUsd: null,
			hasEstimate: false,
		};
		const runId = store.startRun("eval");
		const chapter = {
			rawIndex: 9,
			status: "done",
			engine: "claude-api",
			model: "claude-opus-5-5",
			costUsd: 0.1,
			costIsEstimate: false,
		} as const;
		const quoted = { text: "Eval text 9.", problems: ["Problem 9."], warnings: ["Warning 9."] };
		const report = {
			generation: store.clearance(),
			markdown: "# Report quoting chapter 9",
			facts,
			chapters: [{ ...chapter, ...quoted }],
		};
		await publishEval(workspace, runId, report, [
			{ name: "0009.md", content: "Group 9." },
			{ name: "0012.md", content: "No such group." },
		]);
		const side = (name: string) => join(paths.evalDir, String(runId), name);

		await withdrawUnreleased(workspace);
		expect(epubState(workspace).kind).toBe("valid");
		expect(existsSync(join(paths.chaptersDir, chapterFileName(11, RAW)))).toBe(true);
		expect(existsSync(join(paths.chaptersDir, "notes.md"))).toBe(true);
		expect(existsSync(side("0009.md"))).toBe(true);
		expect(existsSync(side("0012.md"))).toBe(false);

		store.saveNotes(notes(9, true));
		await withdrawUnreleased(workspace);
		expect(existsSync(paths.epub)).toBe(false);
		expect(existsSync(join(paths.chaptersDir, chapterFileName(11, RAW)))).toBe(false);
		expect(existsSync(join(paths.chaptersDir, "notes.md"))).toBe(true);
		expect(existsSync(side("0009.md"))).toBe(false);
		expect(existsSync(join(paths.evalDir, `report-${runId}.md`))).toBe(false);
		// The record stays as its numbers alone (U38): the page still shows them, nothing else is on disk.
		const record = readFileSync(evalStampPath(paths.evalDir, runId), "utf8");
		for (const text of ["# Report", "Eval text 9.", "Problem 9.", "Warning 9."]) {
			expect(record).not.toContain(text);
		}
		expect(releasedEvalRun(workspace, runId)).toEqual({
			current: false,
			reason: expect.any(String),
			facts,
			chapters: [chapter],
		});
		expect(readdirSync(paths.evalDir).filter((name) => name.endsWith(".tmp"))).toEqual([]);
		// A second withdrawal leaves the numbers as they are.
		await withdrawUnreleased(workspace);
		expect(readFileSync(evalStampPath(paths.evalDir, runId), "utf8")).toBe(record);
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

	test("cleanup removes every chapter file it wrote without a released row, and none it did not write", async () => {
		const { store, paths } = workspace;
		await exportBook(workspace, { withHuman: false, epubPath: null });
		const file = (i: number) => join(paths.chaptersDir, chapterFileName(i, RAW));
		expect([11, 12, 13].map((i) => existsSync(file(i)))).toEqual([true, true, true]);
		// A chapter-named file Tsuzuki did not write is the owner's, like any other.
		writeFileSync(join(paths.chaptersDir, "0005.md"), "# Mine\n\nThe owner's.");
		writeFileSync(join(paths.chaptersDir, "notes.md"), "The owner's file.");
		store.saveNotes(notes(4, true));
		expect(store.restampTranslation(11, "translate", "prompt-11", store.clearance())).toBe(true);
		await exportBook(workspace, { withHuman: false, epubPath: null });
		expect([11, 12, 13].map((i) => existsSync(file(i)))).toEqual([true, false, false]);
		expect(existsSync(join(paths.chaptersDir, "0005.md"))).toBe(true);
		expect(existsSync(join(paths.chaptersDir, "notes.md"))).toBe(true);
	});

	describe("round 5: cleanup deletes only what Tsuzuki recorded", () => {
		const facts = {
			chapters: 1,
			models: null,
			measuredUsd: 0.1,
			perChapterUsd: null,
			per1kUsd: null,
			cacheShare: null,
			leftChapters: 0,
			projectedUsd: null,
			hasEstimate: false,
		};
		const evalReport = () => {
			const chapter: SavedEvalChapter = {
				rawIndex: 9,
				status: "done",
				engine: "claude-api",
				model: "claude-opus-5-5",
				costUsd: 0.1,
				costIsEstimate: false,
				text: "Eval text 9.",
				problems: [],
				warnings: [],
			};
			const generation = workspace.store.clearance();
			return { generation, markdown: "# Report quoting chapter 9", facts, chapters: [chapter] };
		};
		const sides = [
			{ name: "0009.md", content: "Group 9." },
			{ name: "0010.md", content: "Group 10." },
		];
		const owned = (path: string) =>
			existsSync(path) && readFileSync(path, "utf8").startsWith("Mine");

		test("U52: the owner's files in eval/ stay, in a run's folder and in a numbered one", async () => {
			const { store, paths } = workspace;
			const runId = store.startRun("eval");
			await publishEval(workspace, runId, evalReport(), sides);
			const sideDir = join(paths.evalDir, String(runId));
			const mine = [
				join(sideDir, "editor-notes.txt"),
				join(paths.evalDir, "2026", "notes.txt"),
				join(paths.evalDir, "2026", "0009.md"),
				join(paths.evalDir, "report-2027.md"),
			];
			mkdirSync(join(paths.evalDir, "2026"));
			for (const path of mine) writeFileSync(path, "Mine.");

			// An unchanged reimport ends with a withdrawal; a report rewritten in place drops a group.
			await withdrawUnreleased(workspace);
			await publishEval(workspace, runId, evalReport(), sides.slice(0, 1));
			expect(mine.filter(owned)).toEqual(mine);
			expect(existsSync(join(sideDir, "0009.md"))).toBe(true);
			expect(existsSync(join(sideDir, "0010.md"))).toBe(false);

			store.saveNotes(notes(9, true));
			await withdrawUnreleased(workspace);
			expect(existsSync(join(sideDir, "0009.md"))).toBe(false);
			expect(existsSync(join(paths.evalDir, `report-${runId}.md`))).toBe(false);
			expect(mine.filter(owned)).toEqual(mine);
		});

		test("U51: cleanup never deletes through a side folder or a chapter folder that is a link", async () => {
			const { store, paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			const runId = store.startRun("eval");
			await publishEval(workspace, runId, evalReport(), sides);
			const outside = join(root, "outside");
			const mine = ["0009.md", "0010.md", "0012.md"].map((name) => join(outside, name));
			mkdirSync(outside);
			for (const path of mine) writeFileSync(path, "Mine.");
			const sideDir = join(paths.evalDir, String(runId));
			rmSync(sideDir, { recursive: true });
			symlinkSync(outside, sideDir);
			rmSync(paths.chaptersDir, { recursive: true });
			symlinkSync(outside, paths.chaptersDir);

			// Nothing changed: a current run's folder now lists 0012.md, a name no group has.
			await withdrawUnreleased(workspace);
			store.saveNotes(notes(9, true));
			store.saveNotes(notes(12, true));
			await withdrawUnreleased(workspace);
			expect(mine.filter(owned)).toEqual(mine);
		});

		test("U53: an EPUB built under an earlier title is withdrawn with the rest", async () => {
			const { store } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			const earlier = workspace.paths.epub;
			workspace.saveConfig({
				...workspace.config,
				book: { ...workspace.config.book, title: "Renamed" },
			});
			expect(workspace.paths.epub).not.toBe(earlier);
			await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(existsSync(earlier)).toBe(true);

			store.saveNotes(notes(12, true));
			await withdrawUnreleased(workspace);
			expect(existsSync(earlier)).toBe(false);
			expect(existsSync(workspace.paths.epub)).toBe(false);
		});

		test("U53: the staging file of a build that crashed before its rename is withdrawn", async () => {
			const { paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			const script = join(root, "crash.ts");
			const imports = {
				store: resolve(import.meta.dir, "../store/index.ts"),
				export: resolve(import.meta.dir, "export.ts"),
			};
			writeFileSync(
				script,
				`import { openWorkspace } from ${JSON.stringify(imports.store)};
import { exportBook } from ${JSON.stringify(imports.export)};
const workspace = openWorkspace(process.argv[2] ?? "", { exclusive: "crash" });
await exportBook(workspace, { withHuman: true, epubPath: null }, { rename: async () => process.exit(3) });
`,
			);
			const child = Bun.spawn([process.execPath, script, paths.root], { stderr: "pipe" });
			expect(await child.exited).toBe(3);
			const staged = () => readdirSync(join(paths.root, "out")).filter((n) => n.endsWith(".tmp"));
			expect(staged()).toHaveLength(1);

			await withdrawUnreleased(workspace);
			expect(staged()).toEqual([]);
			// The crashed build's manifest does not match the file left in place, so it goes too.
			expect(existsSync(paths.epub)).toBe(false);
		});

		test("U54: a stale record whose rewrite fails is deleted, not left holding its text", async () => {
			const { store, paths } = workspace;
			const runId = store.startRun("eval");
			await publishEval(workspace, runId, evalReport(), sides);
			store.saveNotes(notes(9, true));
			// The rewrite records its staging name first; that write fails here.
			const failing: Workspace = {
				...workspace,
				store: {
					...store,
					recordFile: () => {
						throw new Error("The disk is full.");
					},
				},
			};
			await withdrawUnreleased(failing);
			expect(existsSync(evalStampPath(paths.evalDir, runId))).toBe(false);
			expect(releasedEvalRun(workspace, runId)).toBeNull();
			expect(existsSync(join(paths.evalDir, `report-${runId}.md`))).toBe(false);
		});

		test("U54: when the record can be neither rewritten nor deleted, withdrawal throws", async () => {
			const { store, paths } = workspace;
			const runId = store.startRun("eval");
			await publishEval(workspace, runId, evalReport(), sides);
			store.saveNotes(notes(9, true));
			chmodSync(paths.evalDir, 0o555);
			try {
				await expect(withdrawUnreleased(workspace)).rejects.toThrow(
					`eval/report-${runId}.json still holds the text`,
				);
			} finally {
				chmodSync(paths.evalDir, 0o755);
			}
			expect(readFileSync(evalStampPath(paths.evalDir, runId), "utf8")).toContain("Eval text 9.");
		});
	});

	describe("round 6: a recorded path is deleted only while it holds what Tsuzuki published", () => {
		const mine = (path: string) => existsSync(path) && readFileSync(path, "utf8") === "Mine.";
		const chapterFile = (i: number) => join(workspace.paths.chaptersDir, chapterFileName(i, RAW));
		// Build hooks that hold the EPUB at its final rename until `gate` opens.
		const heldBuild = () => {
			const reached = Promise.withResolvers<void>();
			const gate = Promise.withResolvers<void>();
			const building = exportBook(
				workspace,
				{ withHuman: false, epubPath: null },
				{
					rename: async (from, to) => {
						reached.resolve();
						await gate.promise;
						await rename(from, to);
					},
				},
			);
			return { reached: reached.promise, open: () => gate.resolve(), building };
		};

		test("U62: a build that fails at its rename records nothing", async () => {
			const { store, paths } = workspace;
			const failing = {
				rename: async () => {
					throw new Error("The disk is full.");
				},
			};
			await expect(
				exportBook(workspace, { withHuman: false, epubPath: null }, failing),
			).rejects.toThrow("The disk is full.");
			expect(existsSync(paths.epub)).toBe(false);
			expect(store.managedFiles().filter((file) => file.kind !== "chapter")).toEqual([]);
		});

		test("a rebuild refuses to write over an EPUB the owner put at its path, and writes nothing", async () => {
			const { paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			writeFileSync(paths.epub, "Mine.");
			rmSync(chapterFile(13));
			await expect(exportBook(workspace, { withHuman: false, epubPath: null })).rejects.toThrow(
				'Tsuzuki did not write "out/book.epub" in the novel folder, so it will not write over it. Move that file out of the way, or choose another EPUB path with `tsuzuki export --epub <path>`, then try again.',
			);
			expect(mine(paths.epub)).toBe(true);
			// Refused before anything was written.
			expect(existsSync(chapterFile(13))).toBe(false);
			// The build writes once the owner moves the file.
			renameSync(paths.epub, join(root, "mine.epub"));
			await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(epubState(workspace).kind).toBe("valid");
			expect(readFileSync(join(root, "mine.epub"), "utf8")).toBe("Mine.");
		});

		test("a rebuild refuses to write over a chapter file the owner put at its path", async () => {
			const { paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			writeFileSync(chapterFile(12), "Mine.");
			const before = readFileSync(paths.epub);
			await expect(exportBook(workspace, { withHuman: false, epubPath: null })).rejects.toThrow(
				`Tsuzuki did not write "${relative(paths.root, chapterFile(12))}" in the novel folder, so it will not write over it. Move that file out of the way, then try again.`,
			);
			expect(mine(chapterFile(12))).toBe(true);
			expect(readFileSync(paths.epub)).toEqual(before);
			// The translate worker's own write of that chapter refuses the same way.
			await expect(writeChapterOutput(workspace, 12)).rejects.toThrow("will not write over it");
			expect(mine(chapterFile(12))).toBe(true);
		});

		test("a refused export keeps the saved --with-human choice", async () => {
			const { paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			writeFileSync(paths.epub, "Mine.");
			expect(workspace.config.export.withHuman).toBe(false);
			await expect(exportNovel(workspace, { withHuman: true, epubPath: null })).rejects.toThrow(
				"will not write over it",
			);
			expect(workspace.config.export.withHuman).toBe(false);
			const saved = JSON.parse(readFileSync(join(paths.root, "tsuzuki.json"), "utf8"));
			expect(saved.export.withHuman).toBe(false);
		});

		test("a file at an output path with the bytes Tsuzuki would write is taken as Tsuzuki's", async () => {
			const { store, paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			// As an older Tsuzuki left it: the same bytes, no record.
			const path = relative(paths.root, chapterFile(12));
			store.forgetFile(path);
			await exportBook(workspace, { withHuman: false, epubPath: null });
			expect(store.managedFiles().map((file) => file.path)).toContain(path);
			store.saveNotes(notes(12, true));
			await withdrawUnreleased(workspace);
			expect(existsSync(chapterFile(12))).toBe(false);
		});

		test("an --epub path outside the novel is the owner's choice, written over as before", async () => {
			const outside = join(root, "elsewhere.epub");
			writeFileSync(outside, "An earlier copy.");
			await exportBook(workspace, { withHuman: false, epubPath: outside });
			// A ZIP now: the build wrote over it.
			expect(readFileSync(outside).subarray(0, 2).toString()).toBe("PK");
		});

		test("U62: an EPUB the owner put in place of a build stays through an unchanged reimport", async () => {
			const { store, paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			writeFileSync(paths.epub, "Mine.");
			// An unchanged reimport ends with a withdrawal, which reads the file as invalid.
			await withdrawUnreleased(workspace);
			expect(mine(paths.epub)).toBe(true);
			expect(store.managedFiles().filter((file) => file.kind === "epub")).toEqual([]);
		});

		test("U62: a record without an identity proves nothing, so withdrawal forgets it and keeps the file", async () => {
			const { store, paths } = workspace;
			mkdirSync(paths.chaptersDir, { recursive: true });
			writeFileSync(chapterFile(12), "Mine.");
			// What a schema 6 record looks like after the upgrade to 7.
			const path = relative(paths.root, chapterFile(12));
			store.recordFile({ path, kind: "chapter", runId: null, rawIndex: 12, sha256: null });
			store.saveNotes(notes(12, true));
			await withdrawUnreleased(workspace);
			expect(mine(chapterFile(12))).toBe(true);
			expect(store.managedFiles()).toEqual([]);
		});

		test("U63: cleanup never deletes through a folder inside the novel that is a link", async () => {
			const { store, paths } = workspace;
			await exportBook(workspace, { withHuman: false, epubPath: null });
			// The owner moves the chapter files to a folder of their own and links the old name to it.
			const kept = join(paths.root, "mine");
			renameSync(paths.chaptersDir, kept);
			symlinkSync(kept, paths.chaptersDir);
			const copies = readdirSync(kept);
			expect(copies).toHaveLength(3);
			store.saveNotes(notes(4, true));
			await withdrawUnreleased(workspace);
			expect(readdirSync(kept)).toEqual(copies);
		});

		test("U74: a writer refuses to publish through a folder inside the novel that is a link", async () => {
			const { store, paths } = workspace;
			// out/chapters links to another folder of the novel before anything was written.
			const elsewhere = join(paths.root, "elsewhere");
			mkdirSync(elsewhere);
			rmSync(paths.chaptersDir, { recursive: true, force: true });
			mkdirSync(dirname(paths.chaptersDir), { recursive: true });
			symlinkSync(elsewhere, paths.chaptersDir);
			const sentence =
				'"out/chapters" in the novel folder is a link to another folder, so Tsuzuki will not write through it. Replace it with a real folder, then try again.';
			await expect(exportBook(workspace, { withHuman: false, epubPath: null })).rejects.toThrow(
				sentence,
			);
			await expect(writeChapterOutput(workspace, 12)).rejects.toThrow(sentence);
			expect(readdirSync(elsewhere)).toEqual([]);
			expect(existsSync(paths.epub)).toBe(false);
			expect(store.managedFiles()).toEqual([]);
		});

		test("U64: a withdrawal waits for a build held at its rename, then withdraws what it published", async () => {
			const { store, paths } = workspace;
			const build = heldBuild();
			await build.reached;
			store.saveNotes(notes(12, true));
			const withdrawing = withdrawUnreleased(workspace);
			await Promise.race([withdrawing, Bun.sleep(50)]);
			build.open();
			await build.building;
			await withdrawing;
			expect(existsSync(paths.epub)).toBe(false);
			expect(store.managedFiles()).toEqual([]);
		});

		test("U64: a build that waited behind a turn builds the EPUB from what is released when it publishes", async () => {
			const { store, paths } = workspace;
			const gate = Promise.withResolvers<void>();
			const entered = Promise.withResolvers<void>();
			const holding = withManagedFiles(workspace, async () => {
				entered.resolve();
				await gate.promise;
			});
			await entered.promise;
			// The build reads the book now, then waits for the turn the test holds.
			const building = exportBook(workspace, { withHuman: false, epubPath: null });
			await Bun.sleep(10);
			store.saveNotes(notes(12, true));
			gate.resolve();
			await holding;
			await building;
			// The flag raised the generation, so nothing is released: no EPUB is put back.
			expect(epubState(workspace).kind).toBe("none");
			expect(existsSync(paths.epub)).toBe(false);
			expect(store.managedFiles().filter((file) => file.kind === "epub")).toEqual([]);
		});

		test("U64: a chapter writer held behind a build checks its row when it publishes", async () => {
			const { store } = workspace;
			const build = heldBuild();
			await build.reached;
			const writing = writeChapterOutput(workspace, 12);
			store.saveNotes(notes(12, true));
			build.open();
			await build.building;
			await writing;
			expect(existsSync(chapterFile(12))).toBe(false);
		});
	});
});
