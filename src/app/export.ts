// Rewrites out/chapters/*.md and builds the EPUB from released text only
// (ADR 0002). The CLI's `export`, the web Build and translate's EPUB rebuilds
// call it; `exportNovel` adds the remembered "fan-translated chapters first"
// choice. Every caller holds the novel's lock, so no build can publish an EPUB
// that `withdrawUnreleased` removed meanwhile. An EPUB is published with a
// manifest of what it holds, and `epubState` is the one read of whether it may
// be served.

import { createHash } from "node:crypto";
import { readdir, readFile, rename, rm } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { readInside } from "../core/fs.ts";
import type { Store, TranslationInfo, Workspace } from "../core/store.ts";
import type { Chapter, ChapterNotes } from "../core/types.ts";
import {
	chapterFileName,
	chapterTitle,
	type OutputChapter,
	writeChapterFile,
	writeEpubTemp,
} from "../ingest/index.ts";
import { rangeOf } from "../translate/chapters.ts";
import { translateStart, withdrawEvalRecord } from "../translate/index.ts";

/** Options of `exportBook`. `epubPath` null writes the workspace's default EPUB. */
export type ExportOptions = { withHuman: boolean; epubPath: string | null };

/** What a built EPUB holds, chapter by kind. Placeholders count under the reason they stand in for. */
export type EpubCounts = {
	human: number;
	translated: number;
	flagged: number;
	refused: number;
	blocked: number;
	pending: number;
};

/**
 * One item of text in an EPUB: a machine chapter by its translation row's id,
 * or a fan chapter by the sha256 of its title and text (`fanItemHash`), since
 * the EPUB embeds both. Placeholders hold no text and are no item.
 */
export type EpubItem = { raw: number; row: number } | { human: number; sha256: string };

/**
 * The record of a built EPUB, in `meta.epub_build:<path>`: the sha256 of the
 * file, the choice it was built with, what it holds by kind, and every item of
 * text in it. Written before the file is renamed into place.
 */
export type EpubManifest = {
	sha256: string;
	withHuman: boolean;
	counts: EpubCounts;
	items: EpubItem[];
};

/**
 * Whether an EPUB may be served. `invalid`: its bytes are not the manifest's,
 * an item is no longer released, there is no readable manifest, or the path
 * leads out of the novel folder. `valid` carries the bytes that were checked,
 * so they are what is served; `upToDate` is false when a build now would hold
 * other items, counts or choice.
 */
export type EpubState =
	| { kind: "none" }
	| { kind: "invalid" }
	| { kind: "valid"; upToDate: boolean; name: string; bytes: Uint8Array; manifest: EpubManifest };

/** What `exportBook` built. `epubPath` and `counts` are null when there was nothing to build. */
export type ExportResult = { chapters: number; epubPath: string | null; counts: EpubCounts | null };

/** Test seam: how the built file is renamed into place (`fs.rename` by default). */
export type ExportHooks = { rename?: (from: string, to: string) => Promise<void> };

// Names the chapter writer produces (zero-padded to at least 4 digits); any other file is the user's.
const CHAPTER_FILE = /^\d{4,}\.md$/;

// One meta row per EPUB path, so `export --epub` elsewhere never vouches for the default file.
const buildKey = (path: string) => `epub_build:${resolve(path)}`;

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex");

// A fan chapter's identity in a manifest: its title and its text, both of which the EPUB
// embeds (U43). `Chapter.sha256` covers the text alone, so a manifest from before this names
// its fan items by another hash and reads as invalid.
const fanItemHash = ({ title, text }: Pick<Chapter, "title" | "text">) =>
	sha256(JSON.stringify([title, text]));

const COUNT_KINDS = ["human", "translated", "flagged", "refused", "blocked", "pending"] as const;

const isCounts = (value: unknown): value is EpubCounts =>
	typeof value === "object" &&
	value !== null &&
	COUNT_KINDS.every((key) => typeof Reflect.get(value, key) === "number");

const isItem = (value: unknown): value is EpubItem => {
	if (typeof value !== "object" || value === null) return false;
	const field = (key: string): unknown => Reflect.get(value, key);
	return (
		(typeof field("raw") === "number" && typeof field("row") === "number") ||
		(typeof field("human") === "number" && typeof field("sha256") === "string")
	);
};

/** The manifest of the EPUB at `path`, or null when there is none or it is from before manifests. */
function readManifest(store: Store, path: string): EpubManifest | null {
	let value: unknown;
	try {
		value = JSON.parse(store.getMeta(buildKey(path)) ?? "");
	} catch {
		return null;
	}
	if (typeof value !== "object" || value === null) return null;
	const hash: unknown = Reflect.get(value, "sha256");
	const withHuman: unknown = Reflect.get(value, "withHuman");
	const counts: unknown = Reflect.get(value, "counts");
	const items: unknown = Reflect.get(value, "items");
	return typeof hash === "string" &&
		typeof withHuman === "boolean" &&
		isCounts(counts) &&
		Array.isArray(items) &&
		items.every(isItem)
		? { sha256: hash, withHuman, counts, items }
		: null;
}

/** True while `item` is still what the store releases. */
function stillReleased(store: Store, item: EpubItem): boolean {
	if ("raw" in item) {
		const info = store.translationInfo(item.raw, "translate");
		return info?.released === true && info.id === item.row;
	}
	const chapter = store.releasedChapter("human", item.human);
	return chapter !== null && fanItemHash(chapter) === item.sha256;
}

/** One chapter of the book, what it counts as, and the item of text it holds (null for a placeholder). */
export type BookChapter = OutputChapter & { kind: keyof EpubCounts; item: EpubItem | null };

/** The book as a build would hold it now. */
export type BookContents = { chapters: BookChapter[]; counts: EpubCounts; items: EpubItem[] };

// A placeholder names only the chapter's number: a blocked chapter's title is its text too.
// `why` null says the chapter is simply not translated yet.
function placeholder(index: number, kind: keyof EpubCounts, why: string | null): BookChapter {
	return {
		index,
		title: `Chapter ${index}`,
		markdown: `# Chapter ${index}\n\n*Chapter ${index} is not translated${why === null ? " yet" : `: ${why}`}.*`,
		kind,
		item: null,
	};
}

// Why a blocked chapter is not in the book, from its notes (flags only, no text).
function blockedWhy(notes: ChapterNotes | null): string {
	return notes?.contentFlags.checkRefused === true && !notes.contentFlags.minorsInSexualContent
		? "the content check was refused, so it was not sent"
		: "it was blocked because it was flagged for sexual content involving minors";
}

const hasText = (info: TranslationInfo | null) =>
	info !== null && (info.status === "done" || info.status === "flagged");

/**
 * The book a build would hold now, read through the release reads only, or
 * null when no translate row is released (nothing to build). Released `done`
 * and `flagged` rows are chapters; released `refused` rows, raw chapters that
 * are blocked, and chapters with no released row between two exported ones
 * (with `withHuman`, between the end of the fan translation and the last
 * exported one) are placeholders that name only the chapter number, so a gap
 * is never silent. With `withHuman`, released fan chapters come first; a fan
 * chapter of a pair that is not released is a placeholder (blocked when a raw
 * chapter of its pair is blocked, pending while one is not checked yet), and
 * one outside any pair is left out (H7). Read in one `store.snapshot`.
 */
export function bookContents(workspace: Workspace, withHuman: boolean): BookContents | null {
	return workspace.store.snapshot(() => readBook(workspace.store, withHuman));
}

function readBook(store: Store, withHuman: boolean): BookContents | null {
	const infos = store.listTranslations("translate");
	if (!infos.some((info) => info.released)) return null;
	const rawIndexes = new Set(store.listChapters("raw").map((c) => c.index));
	const blocked = (index: number) =>
		rawIndexes.has(index) && store.releasedChapter("raw", index) === null;

	const machine: BookChapter[] = [];
	for (const info of infos) {
		if (blocked(info.rawIndex)) {
			machine.push(
				placeholder(info.rawIndex, "blocked", blockedWhy(store.getNotes(info.rawIndex))),
			);
			continue;
		}
		// A row that is not released is stale: pending until translate runs again.
		const row = info.released ? store.releasedTranslation(info.rawIndex, "translate") : null;
		if (row === null) continue;
		switch (row.status) {
			case "done":
			case "flagged": {
				const title = chapterTitle(row.text, row.rawIndex);
				machine.push({
					index: row.rawIndex,
					title,
					markdown: row.text,
					kind: row.status === "done" ? "translated" : "flagged",
					item: { raw: row.rawIndex, row: row.id },
				});
				break;
			}
			case "refused":
				machine.push(
					placeholder(
						row.rawIndex,
						"refused",
						`the model refused it (${row.refusedBy.join(", ")})`,
					),
				);
				break;
			case "blocked":
				machine.push(
					placeholder(row.rawIndex, "blocked", blockedWhy(store.getNotes(row.rawIndex))),
				);
				break;
		}
	}
	// A chapter with no released row between two exported ones (not checked, stale, or failed)
	// is a gap too. With the fan chapters first, the gaps start where the fan translation ends.
	const alignment = store.getAlignment();
	const start = translateStart(alignment);
	const exported = new Set(machine.map((c) => c.index));
	const last = Math.max(0, ...exported);
	const first = withHuman ? start : Math.min(...exported);
	for (let index = first; index < last; index++) {
		if (exported.has(index) || !rawIndexes.has(index)) continue;
		machine.push(
			blocked(index)
				? placeholder(index, "blocked", blockedWhy(store.getNotes(index)))
				: placeholder(index, "pending", null),
		);
	}
	machine.sort((a, b) => a.index - b.index);

	let chapters = machine;
	if (withHuman) {
		const human = store.listChapters("human").flatMap((info): BookChapter[] => {
			const chapter = store.releasedChapter("human", info.index);
			if (chapter) {
				return [
					{
						index: chapter.index,
						title: chapter.title,
						markdown: `# ${chapter.title}\n\n${chapter.text}`,
						kind: "human",
						item: { human: chapter.index, sha256: fanItemHash(chapter) },
					},
				];
			}
			const pair = alignment.find(
				(g) => g.raw && g.human && g.human.from <= info.index && info.index <= g.human.to,
			)?.raw;
			if (!pair) return [];
			return rangeOf(pair.from, pair.to).some(blocked)
				? [placeholder(info.index, "blocked", "it belongs to a blocked chapter")]
				: [placeholder(info.index, "pending", "its raw chapter is not checked yet")];
		});
		chapters = [...human, ...machine.filter((c) => c.index >= start)];
	}
	const counts: EpubCounts = {
		human: 0,
		translated: 0,
		flagged: 0,
		refused: 0,
		blocked: 0,
		pending: 0,
	};
	for (const chapter of chapters) counts[chapter.kind] += 1;
	const items = chapters.flatMap((c) => (c.item ? [c.item] : []));
	return { chapters, counts, items };
}

/**
 * Writes a markdown file for every released `done` or `flagged` translation,
 * runs `withdrawUnreleased` (so every other chapter file goes; the owner's own
 * files are kept), and builds the EPUB from `bookContents`. The file is written to a temp file, its
 * manifest is saved, and then it is renamed into place: any interleaving of
 * two builds, or a crash between the two steps, leaves a file and a manifest
 * whose hashes differ, which `epubState` reads as invalid. Builds nothing, and
 * deletes the default EPUB, when no translate row is released.
 */
export async function exportBook(
	workspace: Workspace,
	options: ExportOptions,
	hooks: ExportHooks = {},
): Promise<ExportResult> {
	const { store, paths, config } = workspace;
	const epubPath = options.epubPath ?? paths.epub;
	const rawCount = store.chapterCount("raw");
	const contents = bookContents(workspace, options.withHuman);
	for (const chapter of contents?.chapters ?? []) {
		if (chapter.item !== null && "raw" in chapter.item) {
			await writeChapterFile(paths.chaptersDir, chapter, rawCount);
		}
	}
	await withdrawUnreleased(workspace);
	if (contents === null) {
		store.setMeta(buildKey(epubPath), "");
		store.setMeta(buildKey(paths.epub), "");
		await rm(paths.epub, { force: true });
		return { chapters: 0, epubPath: null, counts: null };
	}

	const book = { title: config.book.title, author: config.book.author };
	const temp = await writeEpubTemp(epubPath, book, contents.chapters);
	try {
		const manifest: EpubManifest = {
			sha256: sha256(await readFile(temp)),
			withHuman: options.withHuman,
			counts: contents.counts,
			items: contents.items,
		};
		store.setMeta(buildKey(epubPath), JSON.stringify(manifest));
		await (hooks.rename ?? rename)(temp, epubPath);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
	return { chapters: contents.chapters.length, epubPath, counts: contents.counts };
}

/**
 * The one read of a built EPUB (default: the workspace's). Loads the bytes
 * once through `readInside`; the file is valid when they hash to the
 * manifest's sha256 and every item is still released, and up to date when a
 * build with the remembered choice would hold the same items and counts. The
 * manifest, the item checks and the build-now comparison are one
 * `store.snapshot`, so the answer holds for one state of the database (U45).
 */
export function epubState(workspace: Workspace, path = workspace.paths.epub): EpubState {
	const { store, config } = workspace;
	let bytes: Buffer | null;
	try {
		bytes = readInside(workspace.paths.root, path);
	} catch {
		return { kind: "invalid" };
	}
	if (bytes === null) return { kind: "none" };
	const hash = sha256(bytes);
	return store.snapshot((): EpubState => {
		const manifest = readManifest(store, path);
		if (manifest === null || hash !== manifest.sha256) return { kind: "invalid" };
		if (!manifest.items.every((item) => stillReleased(store, item))) return { kind: "invalid" };
		const now = bookContents(workspace, config.export.withHuman);
		const upToDate =
			now !== null &&
			manifest.withHuman === config.export.withHuman &&
			JSON.stringify(now.items) === JSON.stringify(manifest.items) &&
			JSON.stringify(now.counts) === JSON.stringify(manifest.counts);
		return { kind: "valid", upToDate, name: basename(path), bytes, manifest };
	});
}

/**
 * Removes every file the owner can open directly that holds text no longer
 * released (U38): each chapter file in out/chapters/ without a released
 * `done` or `flagged` row (the owner's own files are kept), the workspace's
 * EPUB when `epubState` is `invalid`, and the eval copies (`report-<runId>.md`
 * and `eval/<runId>/`) of a run whose published record is not current, or a
 * side file whose group is not released now. Such a record is rewritten down
 * to its numbers (`withdrawEvalRecord`), which the page still shows. Checked
 * file by file, so a chapter a running translate just saved keeps its file.
 * Call it under the novel's lock: `driveStep` runs it at the end of every
 * run, `importSides` and `alignNovel` at their end, `exportBook` in every build.
 */
export async function withdrawUnreleased(workspace: Workspace): Promise<void> {
	const { store, paths } = workspace;
	const rawCount = store.chapterCount("raw");
	for (const name of await readdir(paths.chaptersDir).catch(() => [])) {
		if (!CHAPTER_FILE.test(name)) continue;
		const index = Number.parseInt(name, 10);
		const info = store.translationInfo(index, "translate");
		const keep = name === chapterFileName(index, rawCount) && hasText(info) && info?.released;
		if (!keep) await rm(join(paths.chaptersDir, name), { force: true });
	}

	if (epubState(workspace).kind === "invalid") await rm(paths.epub, { force: true });

	const runs = new Set<number>();
	for (const name of await readdir(paths.evalDir).catch(() => [])) {
		const run = /^(?:report-)?(\d+)(?:\.md|\.json)?$/.exec(name)?.[1];
		if (run !== undefined) runs.add(Number(run));
	}
	const alignment = store.getAlignment();
	// A side file is named by its group's first raw chapter, and quotes the whole group.
	const groupReleased = (rawFrom: number) =>
		alignment.some(
			({ raw, human }) =>
				raw?.from === rawFrom &&
				human !== null &&
				rangeOf(raw.from, raw.to).every((i) => store.releasedChapter("raw", i) !== null) &&
				rangeOf(human.from, human.to).every((i) => store.releasedChapter("human", i) !== null),
		);
	for (const runId of runs) {
		const sideDir = join(paths.evalDir, String(runId));
		if (!(await currentEvalRecord(workspace, runId))) {
			await rm(join(paths.evalDir, `report-${runId}.md`), { force: true });
			await rm(sideDir, { recursive: true, force: true });
			continue;
		}
		for (const name of await readdir(sideDir).catch(() => [])) {
			if (!CHAPTER_FILE.test(name) || !groupReleased(Number.parseInt(name, 10))) {
				await rm(join(sideDir, name), { force: true });
			}
		}
	}
}

// True when run `runId`'s published eval record is current; one that is not is rewritten down
// to its numbers. A record that leads out of the novel folder, or cannot be read, is not current.
async function currentEvalRecord(workspace: Workspace, runId: number): Promise<boolean> {
	try {
		return await withdrawEvalRecord(workspace, runId);
	} catch {
		return false;
	}
}

/** Options of `exportNovel`. `withHuman` null keeps the choice tsuzuki.json last saved. */
export type ExportNovelOptions = { withHuman: boolean | null; epubPath: string | null };

/**
 * Saves a changed `withHuman` choice to tsuzuki.json, then runs `exportBook` with the
 * choice now in force. Saving writes tsuzuki.json, so a caller passing a choice holds the lock.
 */
export async function exportNovel(
	workspace: Workspace,
	options: ExportNovelOptions,
): Promise<ExportResult> {
	const { config } = workspace;
	if (options.withHuman !== null && options.withHuman !== config.export.withHuman) {
		workspace.saveConfig({ ...config, export: { withHuman: options.withHuman } });
	}
	return exportBook(workspace, {
		withHuman: workspace.config.export.withHuman,
		epubPath: options.epubPath,
	});
}
